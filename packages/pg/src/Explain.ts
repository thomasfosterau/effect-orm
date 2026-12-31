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
import * as Predicate from "effect/Predicate";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Option from "effect/Option";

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
  readonly raw: UnknownFields;
}

export interface Plan {
  readonly root: PlanNode;
  /** In milliseconds, with `analyze` or `summary`. */
  readonly planningTime: Option.Option<number>;
  /** In milliseconds, with `analyze`. */
  readonly executionTime: Option.Option<number>;
  /** Trigger timings, with `analyze`. */
  readonly triggers: ReadonlyArray<UnknownFields>;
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

const Fields = Schema.Record(Schema.String, Schema.Unknown);
const optionalString = Schema.optionalKey(Schema.String);
const optionalNumber = Schema.optionalKey(Schema.Finite);

/** A plan node as `EXPLAIN (FORMAT JSON)` reports it: the fields read here, and any others. */
interface RawNode extends UnknownFields {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly Alias?: string;
  readonly "Index Name"?: string;
  readonly "Join Type"?: string;
  readonly "Parent Relationship"?: string;
  readonly "Startup Cost"?: number;
  readonly "Total Cost"?: number;
  readonly "Plan Rows"?: number;
  readonly "Plan Width"?: number;
  readonly "Actual Startup Time"?: number;
  readonly "Actual Total Time"?: number;
  readonly "Actual Rows"?: number;
  readonly "Actual Loops"?: number;
  readonly Plans?: ReadonlyArray<RawNode>;
}

const RawNode: Schema.Codec<RawNode> = Schema.StructWithRest(
  Schema.Struct({
    "Node Type": Schema.String,
    "Relation Name": optionalString,
    Alias: optionalString,
    "Index Name": optionalString,
    "Join Type": optionalString,
    "Parent Relationship": optionalString,
    "Startup Cost": optionalNumber,
    "Total Cost": optionalNumber,
    "Plan Rows": optionalNumber,
    "Plan Width": optionalNumber,
    "Actual Startup Time": optionalNumber,
    "Actual Total Time": optionalNumber,
    "Actual Rows": optionalNumber,
    "Actual Loops": optionalNumber,
    Plans: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<RawNode> => RawNode))),
  }),
  [Fields],
);

const Output = Schema.Tuple([
  Schema.StructWithRest(
    Schema.Struct({
      Plan: RawNode,
      "Planning Time": optionalNumber,
      "Execution Time": optionalNumber,
      Triggers: Schema.optionalKey(Schema.Array(Fields)),
      Settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
    [Fields],
  ),
]);

/** Drivers return the `QUERY PLAN` column parsed, or as JSON text. */
const decodeOutput = Schema.decodeUnknownEffect(
  Schema.Union([Schema.fromJsonString(Output), Output]),
);

const node = (raw: RawNode): PlanNode => {
  const { Plans: children, ...rest } = raw;
  return {
    nodeType: raw["Node Type"],
    relationName: Option.fromUndefinedOr(raw["Relation Name"]),
    alias: Option.fromUndefinedOr(raw.Alias),
    indexName: Option.fromUndefinedOr(raw["Index Name"]),
    joinType: Option.fromUndefinedOr(raw["Join Type"]),
    parentRelationship: Option.fromUndefinedOr(raw["Parent Relationship"]),
    startupCost: Option.fromUndefinedOr(raw["Startup Cost"]),
    totalCost: Option.fromUndefinedOr(raw["Total Cost"]),
    planRows: Option.fromUndefinedOr(raw["Plan Rows"]),
    planWidth: Option.fromUndefinedOr(raw["Plan Width"]),
    actualStartupTime: Option.fromUndefinedOr(raw["Actual Startup Time"]),
    actualTotalTime: Option.fromUndefinedOr(raw["Actual Total Time"]),
    actualRows: Option.fromUndefinedOr(raw["Actual Rows"]),
    actualLoops: Option.fromUndefinedOr(raw["Actual Loops"]),
    plans: (children ?? []).map(node),
    raw: rest,
  };
};

const flatten = (
  planNode: PlanNode,
  acc: globalThis.Array<PlanNode> = [],
): globalThis.Array<PlanNode> => {
  acc.push(planNode);
  Array.forEach(planNode.plans, (plan) => {
    flatten(plan, acc);
  });
  return acc;
};

/**
 * A plan from `EXPLAIN (FORMAT JSON)`'s output, parsed or as text. Fails
 * with a `SchemaError` when it isn't shaped like a plan.
 */
export const fromJson = (json: unknown): Effect.Effect<Plan, Schema.SchemaError> =>
  Effect.map(decodeOutput(json), (output) => {
    const [top] = output;
    const root = node(top.Plan);
    const nodes = flatten(root);
    const indexes = Array.dedupe(nodes.flatMap((planNode) => Option.toArray(planNode.indexName)));
    return {
      root,
      planningTime: Option.fromUndefinedOr(top["Planning Time"]),
      executionTime: Option.fromUndefinedOr(top["Execution Time"]),
      triggers: top.Triggers ?? [],
      settings: top.Settings ?? {},
      nodes,
      indexes,
      uses: (index) => indexes.includes(Predicate.isString(index) ? index : index.name),
      json: output,
    };
  });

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
      const option = options[key];
      return option === undefined ? [] : [`${sql} ${option ? "TRUE" : "FALSE"}`];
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
): Effect.Effect<Plan, SqlError | Schema.SchemaError | E, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const head = `EXPLAIN (${optionsSql(options)}) `;
    const fragment: Statement.Fragment | string = Predicate.isString(query)
      ? query
      : "toFragment" in query
        ? yield* query.toFragment()
        : query;
    const run = Effect.flatMap(
      Predicate.isString(fragment)
        ? sql.unsafe<{ "QUERY PLAN": unknown }>(head + fragment).withoutTransform
        : sql<{ "QUERY PLAN": unknown }>`${sql.literal(head)}${fragment}`.withoutTransform,
      (rows) => fromJson(rows[0]?.["QUERY PLAN"]),
    );
    if (!(options.analyze && options.rollback)) return yield* run;
    return yield* sql
      .withTransaction(Effect.flatMap(run, (plan) => Effect.fail(new Rollback(plan))))
      .pipe(
        Effect.catch((cause: unknown) =>
          // SAFETY: a `Rollback` carries the plan; any other failure is the run's own.
          cause instanceof Rollback
            ? Effect.succeed(cause.value as Plan)
            : Effect.fail(cause as SqlError | Schema.SchemaError),
        ),
      );
  });
