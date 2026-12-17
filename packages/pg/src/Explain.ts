/**
 * `EXPLAIN` with a typed plan: the planner's tree for a query, and with
 * `analyze: true` what running it cost.
 *
 *     const plan = yield* Explain.explain(
 *       db.select().from(posts).where(eq(posts.author, 42)),
 *       { analyze: true, buffers: true },
 *     )
 *     plan.root.nodeType       // "Index Scan"
 *     plan.uses("posts_author")  // true
 *     plan.executionTime       // ms
 *
 * The query is a built statement (anything with `toFragment()`: a select,
 * insert, update, delete or merge), an `effect/sql` fragment, or SQL text.
 * `analyze: true` runs the statement, so an insert, update or delete
 * changes data: pass `rollback: true` to run it in a transaction that is
 * rolled back.
 *
 * Each node keeps the fields Postgres reported in `raw`, with the common
 * ones named (`nodeType`, `relationName`, `indexName`, costs, row counts
 * and, after `analyze`, actual times).
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";

/** A statement `explain` accepts. */
export type Explainable<E = never> =
  | string
  | Statement.Fragment
  | { readonly toFragment: () => Effect.Effect<Statement.Fragment, E> };

export interface Options {
  /** Run the statement and report actual times and row counts. */
  readonly analyze?: boolean;
  /** Output columns, schema-qualified names and more per node. */
  readonly verbose?: boolean;
  /** Estimated costs (on by default). */
  readonly costs?: boolean;
  /** Buffer usage (with `analyze`, or planning buffers from Postgres 13). */
  readonly buffers?: boolean;
  /** WAL usage, with `analyze`. */
  readonly wal?: boolean;
  /** Per-node timing, with `analyze` (on by default). */
  readonly timing?: boolean;
  /** Planning and execution summary. */
  readonly summary?: boolean;
  /** Settings that differ from their defaults and change the plan. */
  readonly settings?: boolean;
  /** With `analyze`, run the statement in a transaction that is rolled back. */
  readonly rollback?: boolean;
}

/** One node of the plan tree. */
export interface PlanNode {
  /** `Seq Scan`, `Index Scan`, `Hash Join`, `Aggregate`... */
  readonly nodeType: string;
  readonly relationName: Option.Option<string>;
  readonly alias: Option.Option<string>;
  readonly indexName: Option.Option<string>;
  /** `Inner`, `Left`... for joins. */
  readonly joinType: Option.Option<string>;
  /** `Outer`, `Inner`, `Subquery`, `InitPlan`... below a parent. */
  readonly parentRelationship: Option.Option<string>;
  readonly startupCost: Option.Option<number>;
  readonly totalCost: Option.Option<number>;
  readonly planRows: Option.Option<number>;
  readonly planWidth: Option.Option<number>;
  readonly actualStartupTime: Option.Option<number>;
  readonly actualTotalTime: Option.Option<number>;
  readonly actualRows: Option.Option<number>;
  readonly actualLoops: Option.Option<number>;
  /** The node's children. */
  readonly plans: ReadonlyArray<PlanNode>;
  /** Every field Postgres reported for the node, children excepted. */
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface Plan {
  readonly root: PlanNode;
  /** In milliseconds, with `analyze` or `summary`. */
  readonly planningTime: Option.Option<number>;
  /** In milliseconds, with `analyze`. */
  readonly executionTime: Option.Option<number>;
  /** Trigger timings, with `analyze`. */
  readonly triggers: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** Changed settings, with `settings: true`. */
  readonly settings: Readonly<Record<string, string>>;
  /** Every node, depth first from the root. */
  readonly nodes: ReadonlyArray<PlanNode>;
  /** The indexes the plan scans. */
  readonly indexes: ReadonlyArray<string>;
  /** Whether the plan scans this index (by name, or anything with a `name`). */
  readonly uses: (index: string | { readonly name: string }) => boolean;
  /** `EXPLAIN (FORMAT JSON)` as Postgres returned it. */
  readonly json: unknown;
}

const num = (v: unknown): Option.Option<number> => (P.isNumber(v) ? Option.some(v) : Option.none());
const str = (v: unknown): Option.Option<string> => (P.isString(v) ? Option.some(v) : Option.none());

const node = (raw: Record<string, unknown>): PlanNode => {
  const { Plans: children, ...rest } = raw;
  return {
    nodeType: Option.getOrElse(str(raw["Node Type"]), () => ""),
    relationName: str(raw["Relation Name"]),
    alias: str(raw["Alias"]),
    indexName: str(raw["Index Name"]),
    joinType: str(raw["Join Type"]),
    parentRelationship: str(raw["Parent Relationship"]),
    startupCost: num(raw["Startup Cost"]),
    totalCost: num(raw["Total Cost"]),
    planRows: num(raw["Plan Rows"]),
    planWidth: num(raw["Plan Width"]),
    actualStartupTime: num(raw["Actual Startup Time"]),
    actualTotalTime: num(raw["Actual Total Time"]),
    actualRows: num(raw["Actual Rows"]),
    actualLoops: num(raw["Actual Loops"]),
    plans: Array.isArray(children) ? children.map((c) => node(c as Record<string, unknown>)) : [],
    raw: rest,
  };
};

const flatten = (n: PlanNode, acc: Array<PlanNode> = []): Array<PlanNode> => {
  acc.push(n);
  for (const c of n.plans) flatten(c, acc);
  return acc;
};

/** A plan from `EXPLAIN (FORMAT JSON)`'s output. */
export const fromJson = (json: unknown): Plan => {
  const parsed: unknown = P.isString(json) ? JSON.parse(json) : json;
  const top = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown>;
  const root = node((top["Plan"] ?? {}) as Record<string, unknown>);
  const nodes = flatten(root);
  const indexes = [...new Set(nodes.flatMap((n) => Option.toArray(n.indexName)))];
  return {
    root,
    planningTime: num(top["Planning Time"]),
    executionTime: num(top["Execution Time"]),
    triggers: (top["Triggers"] ?? []) as ReadonlyArray<Record<string, unknown>>,
    settings: (top["Settings"] ?? {}) as Record<string, string>,
    nodes,
    indexes,
    uses: (index) => indexes.includes(P.isString(index) ? index : index.name),
    json: parsed,
  };
};

const optionNames = [
  ["analyze", "ANALYZE"],
  ["verbose", "VERBOSE"],
  ["costs", "COSTS"],
  ["buffers", "BUFFERS"],
  ["wal", "WAL"],
  ["timing", "TIMING"],
  ["summary", "SUMMARY"],
  ["settings", "SETTINGS"],
] as const;

/** `EXPLAIN (FORMAT JSON, ...)`'s option list for `options`. */
export const optionsSql = (options: Options = {}): string =>
  [
    "FORMAT JSON",
    ...optionNames.flatMap(([key, sql]) => {
      const v = options[key];
      return v === undefined ? [] : [`${sql} ${v ? "TRUE" : "FALSE"}`];
    }),
  ].join(", ");

/** Rolls a transaction back while keeping the value computed inside it. */
class Rollback<A> {
  constructor(readonly value: A) {}
}

/**
 * Plan `query` (`EXPLAIN (FORMAT JSON)`). With `analyze: true` it runs:
 * see the module's notes.
 */
export const explain = <E = never>(
  query: Explainable<E>,
  options: Options = {},
): Effect.Effect<Plan, SqlError | E, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const head = `EXPLAIN (${optionsSql(options)}) `;
    const fragment: Statement.Fragment | string = P.isString(query)
      ? query
      : "toFragment" in query
        ? yield* query.toFragment()
        : query;
    const run = Effect.map(
      P.isString(fragment)
        ? sql.unsafe<{ "QUERY PLAN": unknown }>(head + fragment).withoutTransform
        : sql<{ "QUERY PLAN": unknown }>`${sql.literal(head)}${fragment}`.withoutTransform,
      (rows) => fromJson(rows[0]?.["QUERY PLAN"]),
    );
    if (!(options.analyze && options.rollback)) return yield* run;
    return yield* sql
      .withTransaction(Effect.flatMap(run, (plan) => Effect.fail(new Rollback(plan))))
      .pipe(
        Effect.catch((e: unknown) =>
          e instanceof Rollback ? Effect.succeed(e.value as Plan) : Effect.fail(e as SqlError),
        ),
      );
  });
