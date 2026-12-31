/**
 * Hold the lint warnings to `lint-budget.json`: fail when a rule warns more
 * often than its budget, or less often without the budget being lowered, so
 * the counts only go down.
 *
 *     node scripts/lint-budget.ts            # check against the budget
 *     node scripts/lint-budget.ts --update   # write the current counts
 */
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type { UnknownFields } from "../packages/core/src/internal/row.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const isRecord = (input: unknown): input is UnknownFields => Predicate.isObjectOrArray(input);

const parse = (text: string): unknown => JSON.parse(text);

const budgetPath = new URL("../lint-budget.json", import.meta.url);

const lint = (): string => {
  try {
    return execFileSync("vp", ["lint", "--format", "json"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    // Errors fail `vp check` on their own; their warnings still count here.
    const stdout = isRecord(error) ? error["stdout"] : undefined;
    if (Predicate.isString(stdout) && stdout !== "") return stdout;
    throw error;
  }
};

const report = parse(lint());
const diagnostics = isRecord(report) ? report["diagnostics"] : undefined;
if (!globalThis.Array.isArray(diagnostics))
  throw new Error("vp lint --format json printed no diagnostics");
const counts: globalThis.Record<string, number> = {};
// SAFETY: `diagnostics` is the array oxlint's JSON report holds.
for (const diagnostic of diagnostics as ReadonlyArray<unknown>) {
  if (
    isRecord(diagnostic) &&
    diagnostic["severity"] === "warning" &&
    Predicate.isString(diagnostic["code"])
  ) {
    counts[diagnostic["code"]] = (counts[diagnostic["code"]] ?? 0) + 1;
  }
}
const current = Record.fromEntries(
  Array.sort(
    Record.toEntries(counts),
    Order.mapInput(Order.String, ([code]: readonly [string, number]) => code),
  ),
);

if (process.argv.includes("--update")) {
  writeFileSync(budgetPath, JSON.stringify(current, null, 2) + "\n");
  console.log("Lint budget updated:", current);
} else {
  const parsed = parse(readFileSync(budgetPath, "utf8"));
  const budget: globalThis.Record<string, number> = {};
  if (isRecord(parsed)) {
    for (const [rule, node] of Object.entries(parsed))
      if (Predicate.isNumber(node)) budget[rule] = node;
  }
  const rules = Array.sort(
    new Set([...Object.keys(budget), ...Object.keys(current)]),
    Order.String,
  );
  const over = rules.filter((rule) => (current[rule] ?? 0) > (budget[rule] ?? 0));
  const under = rules.filter((rule) => (current[rule] ?? 0) < (budget[rule] ?? 0));
  const line = (raw: string) => `  ${raw}: ${current[raw] ?? 0} (budget ${budget[raw] ?? 0})`;
  if (over.length > 0) {
    console.error(`More lint warnings than lint-budget.json allows:\n${over.map(line).join("\n")}`);
    console.error("Fix the new findings; run `vp lint` to list them.");
    process.exit(1);
  }
  if (under.length > 0) {
    console.error(`Fewer lint warnings than budgeted:\n${under.map(line).join("\n")}`);
    console.error("Lower the budget: node scripts/lint-budget.ts --update");
    process.exit(1);
  }
  console.log("Lint warnings within budget:", current);
}
