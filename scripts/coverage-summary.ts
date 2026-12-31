/**
 * Print coverage/coverage-summary.json (from `vp test --coverage`) as a
 * Markdown table, overall and per package, for the GitHub job summary.
 *
 *     node scripts/coverage-summary.ts >> "$GITHUB_STEP_SUMMARY"
 */
import * as Predicate from "effect/Predicate";
import type { UnknownFields } from "../packages/core/src/internal/row.ts";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

interface Metric {
  readonly total: number;
  readonly covered: number;
}
type Metrics = Record<"lines" | "statements" | "functions" | "branches", Metric>;

const keys = ["lines", "statements", "functions", "branches"] as const;
const isRecord = (input: unknown): input is UnknownFields => Predicate.isObjectOrArray(input);
const isMetric = (input: unknown): input is Metric =>
  isRecord(input) && Predicate.isNumber(input.total) && Predicate.isNumber(input.covered);
const isMetrics = (input: unknown): input is Metrics =>
  isRecord(input) && keys.every((key) => isMetric(input[key]));

const parsed: unknown = JSON.parse(readFileSync("coverage/coverage-summary.json", "utf8"));
const summary: Record<string, Metrics> = {};
if (isRecord(parsed)) {
  for (const [file, metrics] of Object.entries(parsed)) {
    if (isMetrics(metrics)) summary[file] = metrics;
  }
}

const packages = new Map<string, Metrics>();
for (const [file, metrics] of Object.entries(summary)) {
  if (file === "total") continue;
  const name = relative(process.cwd(), file).split("/")[1] ?? file;
  const sum = packages.get(name) ?? {
    lines: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
  };
  for (const key of keys) {
    sum[key] = {
      total: sum[key].total + metrics[key].total,
      covered: sum[key].covered + metrics[key].covered,
    };
  }
  packages.set(name, sum);
}

const pct = ({ total, covered }: Metric) =>
  total === 0 ? "n/a" : `${((covered / total) * 100).toFixed(1)}%`;
const row = (name: string, metrics: Metrics) =>
  `| ${name} | ${keys.map((key) => pct(metrics[key])).join(" | ")} |`;

console.log(
  [
    "### Coverage",
    "",
    "| Package | Lines | Statements | Functions | Branches |",
    "| --- | --: | --: | --: | --: |",
    ...Array.sort(
      packages.entries(),
      Order.mapInput(Order.String, ([name]: readonly [string, unknown]) => name),
    ).map(([name, metrics]) => row(name, metrics)),
    ...(summary["total"] ? [row("**All**", summary["total"])] : []),
    "",
    "The full HTML report is in this run's `coverage` artifact.",
  ].join("\n"),
);
