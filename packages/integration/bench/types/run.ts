/**
 * Type-check benchmark: generate a 200-table, 150-view schema with queries,
 * type-check it with `tsc --extendedDiagnostics`, and fail when it exceeds
 * the budget in `budget.json`.
 *
 *     node packages/integration/bench/types/run.ts           # check against the budget
 *     node packages/integration/bench/types/run.ts --update  # record the current numbers (plus headroom)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { generate, QUERIES, TABLES, VIEWS } from "./generate.ts";

const here = import.meta.dirname;
const Budget = Schema.Struct({ instantiations: Schema.Int, types: Schema.Int });
generate(join(here, "generated"));

const tsc = join(here, "../../../../node_modules/.bin/tsc");
let output: string;
try {
  // One checker: parallel ones each count the types they share, so the totals
  // would move with how the files happen to be split between them.
  output = execFileSync(
    tsc,
    ["-p", join(here, "tsconfig.bench.json"), "--extendedDiagnostics", "--checkers", "1"],
    { encoding: "utf8" },
  );
} catch (error) {
  console.error(Predicate.hasProperty(error, "stdout") ? error.stdout : error);
  console.error("The benchmark does not type-check.");
  process.exit(1);
}

const stat = (name: string) => {
  const match = output.match(new RegExp(`^${name}:\\s+([\\d.]+)`, "m"));
  if (!match) throw new Error(`No "${name}" in tsc output`);
  return Number(match[1]);
};
const result = {
  instantiations: stat("Instantiations"),
  types: stat("Types"),
  checkSeconds: stat("Check time"),
  memoryKB: stat("Memory used"),
};
console.log(`${TABLES} tables, ${VIEWS} views, ${QUERIES} queries:`, result);

const budgetPath = join(here, "budget.json");
if (process.argv.includes("--update")) {
  // Instantiations and types are deterministic; time and memory vary by machine.
  const budget = {
    instantiations: Math.ceil(result.instantiations * 1.1),
    types: Math.ceil(result.types * 1.1),
  };
  writeFileSync(budgetPath, JSON.stringify(budget, null, 2) + "\n");
  console.log("Budget updated:", budget);
} else {
  const budget = Schema.decodeUnknownSync(Budget)(JSON.parse(readFileSync(budgetPath, "utf8")));
  const over = (["instantiations", "types"] as const).filter((key) => result[key] > budget[key]);
  if (over.length) {
    console.error(
      `Over budget: ${over.map((key) => `${key} ${result[key]} > ${budget[key]}`).join(", ")}. ` +
        "Find what grew, or run with --update if the increase is intended.",
    );
    process.exit(1);
  }
}
