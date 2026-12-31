/**
 * SQLite's `EXPLAIN QUERY PLAN`, as a tree of steps.
 *
 *     const plan = yield* Explain.queryPlan(
 *       db.select().from(posts).where(eq(posts.author, 42)),
 *     )
 *     plan.uses("posts_by_author")  // true
 *     plan.steps[0].detail          // "SEARCH posts USING INDEX posts_by_author (author=?)"
 *
 * The query is a built statement (anything with `toFragment()`), an
 * `effect/sql` fragment, or SQL text. Nothing runs. SQLite documents the
 * `detail` text as unstable between versions, so `table`, `index` and
 * `operation` are read from it on a best-effort basis.
 */
import * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";

/** A statement `queryPlan` accepts. */
export type Explainable<E = never> =
  | string
  | Statement.Fragment
  | { readonly toFragment: () => Effect.Effect<Statement.Fragment, E> };

/** One step of the plan. */
export interface Step {
  readonly id: number;
  /** `SCAN posts`, `SEARCH posts USING INDEX ...`, `USE TEMP B-TREE FOR ORDER BY`... */
  readonly detail: string;
  /** The detail's first word(s): `SCAN`, `SEARCH`, `USE TEMP B-TREE`, `CO-ROUTINE`... */
  readonly operation: string;
  /** The table (or alias) a `SCAN` or `SEARCH` reads. */
  readonly table?: string;
  /** The index a step uses (`USING [COVERING] INDEX name`). */
  readonly index?: string;
  /** Whether the step looks rows up by primary key or rowid. */
  readonly primaryKey: boolean;
  readonly children: ReadonlyArray<Step>;
}

export interface QueryPlan {
  /** The top-level steps, in order. */
  readonly steps: ReadonlyArray<Step>;
  /** Every step, depth first. */
  readonly all: ReadonlyArray<Step>;
  /** The indexes the plan uses. */
  readonly indexes: ReadonlyArray<string>;
  /** Whether the plan uses this index (by name, or anything with a `name`). */
  readonly uses: (index: string | { readonly name: string }) => boolean;
  /** The tables the plan reads with a full scan (no index). */
  readonly fullScans: ReadonlyArray<string>;
}

interface Row {
  readonly id: number;
  readonly parent: number;
  readonly detail: string;
}

/** A row as the driver gives it: integers are `bigint` on a safe-integer connection. */
interface DriverRow {
  readonly id: number | bigint;
  readonly parent: number | bigint;
  readonly detail: string;
}

const parseStep = (row: Row, children: ReadonlyArray<Step>): Step => {
  const detail = row.detail;
  const access = /^(SCAN|SEARCH)\s+(?:TABLE\s+)?(\S+)/.exec(detail);
  const index = /USING (?:COVERING )?INDEX (\S+)/.exec(detail);
  const operation = access?.[1] ?? /^([A-Z][A-Z-]*(?: [A-Z][A-Z-]*)*)/.exec(detail)?.[1] ?? detail;
  return definedKeys({
    id: row.id,
    detail,
    operation,
    table: access?.[2],
    index: index?.[1],
    primaryKey: /USING (?:INTEGER )?PRIMARY KEY/.test(detail),
    children,
  });
};

/** A plan from `EXPLAIN QUERY PLAN`'s rows (`id`, `parent`, `detail`). */
export const fromRows = (rows: ReadonlyArray<Row>): QueryPlan => {
  const build = (parent: number): globalThis.Array<Step> =>
    rows.filter((row) => row.parent === parent).map((row) => parseStep(row, build(row.id)));
  const steps = build(0);
  const all: globalThis.Array<Step> = [];
  const walk = (step: Step) => {
    all.push(step);
    step.children.forEach(walk);
  };
  steps.forEach(walk);
  const indexes = Array.dedupe(
    all.flatMap((step) => (step.index === undefined ? [] : [step.index])),
  );
  return {
    steps,
    all,
    indexes,
    uses: (index) => indexes.includes(Predicate.isString(index) ? index : index.name),
    fullScans: all.flatMap((step) =>
      step.operation === "SCAN" && step.index === undefined && step.table !== undefined
        ? [step.table]
        : [],
    ),
  };
};

/** Plan `query` with `EXPLAIN QUERY PLAN`, without running it. */
export const queryPlan = <E = never>(
  query: Explainable<E>,
): Effect.Effect<QueryPlan, SqlError | E, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fragment: Statement.Fragment | string = Predicate.isString(query)
      ? query
      : "toFragment" in query
        ? yield* query.toFragment()
        : query;
    const head = "EXPLAIN QUERY PLAN ";
    const rows = Predicate.isString(fragment)
      ? yield* sql.unsafe<DriverRow>(head + fragment).withoutTransform
      : yield* sql<DriverRow>`${sql.literal(head)}${fragment}`.withoutTransform;

    return fromRows(
      rows.map((row) => ({ id: Number(row.id), parent: Number(row.parent), detail: row.detail })),
    );
  });
