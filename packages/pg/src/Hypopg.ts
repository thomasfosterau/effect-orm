/**
 * HypoPG: hypothetical indexes, to see whether Postgres would use an index
 * before building it. PlanetScale installs it in every database.
 *
 *     const byAuthor = Index.make("posts_author_idx", posts, [posts.authorId])
 *
 *     const query = yield* db.select().from(posts).where(eq(posts.authorId, 42)).toFragment()
 *     const result = yield* Hypopg.explain([byAuthor], query)
 *     result.uses(byAuthor)  // true: the planner picks it
 *     result.cost            // the plan's estimated total cost with it
 *
 * Indexes are declared as for the migrator (`Index.make`, `Pgvector.hnsw`,
 * `Tin.index`...), so the one you test is the one you ship. `hide` makes
 * the planner ignore real indexes, to see a query without one.
 *
 * Hypothetical indexes belong to one connection: `explain` creates them,
 * plans the query and removes them inside one transaction.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Migration, SchemaObject, Snapshot } from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import { renderer } from "./Migrator.ts";
import * as P from "effect/Predicate";
import * as R from "effect/Record";

/** The `hypopg` extension. */
export const extension: Extension.Extension<"hypopg"> = Extension.make("hypopg");

type AnyIndex = SchemaObject.SchemaObject & { readonly name: string };

/** The `CREATE INDEX` statement the migrator would run for a declared index. */
export const createIndexSql = (index: AnyIndex): string => {
  const key = (o: object) =>
    SchemaObject.isSchemaObject(o) ? Snapshot.keyOf(SchemaObject.snapshot(o, ctx)) : "table:?";
  const ctx: SchemaObject.SnapshotContext = {
    dialect: Dialect.postgres,
    keyOf: key,
    relationKey: (name) => `table:${name}`,
  };
  const object = SchemaObject.snapshot(index, ctx);
  const to: Snapshot.Snapshot = { version: 2, objects: [object] };
  const { statements } = Migration.render(renderer, Snapshot.empty, to, [
    { _tag: "Create", object },
  ]);
  return Arr.getUnsafe(statements, 0);
};

export interface Hypothetical {
  /** The hypothetical index's OID. */
  readonly oid: number;
  /** HypoPG's name for it, such as `<18284>btree_posts_author_id`. */
  readonly hypoName: string;
  /** The declared index it stands for. */
  readonly index: AnyIndex;
}

export interface ExplainResult {
  /** `EXPLAIN (FORMAT JSON)`'s plan. */
  readonly plan: unknown;
  /** The plan's estimated total cost. */
  readonly cost: number;
  /** The names of the indexes the plan scans: declared names for hypothetical ones. */
  readonly indexes: ReadonlyArray<string>;
  /** Whether the plan scans this index. */
  readonly uses: (index: AnyIndex | string) => boolean;
  /** Each hypothetical index, with its estimated size in bytes. */
  readonly hypothetical: ReadonlyArray<Hypothetical & { readonly size: number }>;
}

/** Every `Index Name` in a JSON plan. */
const indexNames = (plan: unknown, acc: Array<string> = []): Array<string> => {
  if (Array.isArray(plan)) for (const p of plan) indexNames(p, acc);
  else if (P.isObject(plan)) {
    for (const [k, v] of R.toEntries(plan)) {
      if (k === "Index Name" && P.isString(v)) acc.push(v);
      else indexNames(v, acc);
    }
  }
  return acc;
};

const totalCost = (plan: unknown): number => {
  const root = Array.isArray(plan) ? (plan[0] as { Plan?: { "Total Cost"?: unknown } }) : undefined;
  return Number(root?.Plan?.["Total Cost"] ?? Number.NaN);
};

/**
 * Plan `query` as if `indexes` existed (and the `hide` indexes didn't):
 * `EXPLAIN` only, so nothing runs and nothing is built.
 */
export const explain = (
  indexes: ReadonlyArray<AnyIndex>,
  query: Statement.Fragment | string,
  options: { readonly hide?: ReadonlyArray<AnyIndex | string> } = {},
): Effect.Effect<ExplainResult, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const hypothetical: Array<Hypothetical & { size: number }> = [];
        for (const index of indexes) {
          const rows = yield* sql<{ indexrelid: number | string; indexname: string }>`
            SELECT indexrelid, indexname FROM hypopg_create_index(${createIndexSql(index)})`;
          const row = rows[0];
          if (!row) continue;
          const oid = Number(row.indexrelid);
          const size = yield* sql<{ size: number | string | bigint }>`
            SELECT hypopg_relation_size(${oid}::oid) AS size`;
          hypothetical.push({
            oid,
            hypoName: row.indexname,
            index,
            size: Number(size[0]?.size ?? 0),
          });
        }
        for (const hidden of options.hide ?? []) {
          const name = P.isString(hidden) ? hidden : hidden.name;
          yield* sql`SELECT hypopg_hide_index(${name}::regclass::oid)`;
        }
        const rows = P.isString(query)
          ? yield* sql.unsafe<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${query}`)
          : yield* sql<{ "QUERY PLAN": unknown }>`EXPLAIN (FORMAT JSON) ${query}`;
        const raw = rows[0]?.["QUERY PLAN"];
        const plan: unknown = P.isString(raw) ? JSON.parse(raw) : raw;
        const byHypoName = new Map(hypothetical.map((h) => [h.hypoName, h.index.name]));
        const used = indexNames(plan).map((n) => byHypoName.get(n) ?? n);
        return {
          plan,
          cost: totalCost(plan),
          indexes: [...new Set(used)],
          uses: (index: AnyIndex | string) => used.includes(P.isString(index) ? index : index.name),
          hypothetical,
        } satisfies ExplainResult;
      }).pipe(
        Effect.ensuring(
          Effect.ignore(
            Effect.andThen(sql`SELECT hypopg_reset()`, sql`SELECT hypopg_unhide_all_indexes()`),
          ),
        ),
      ),
    ),
  );

/** HypoPG's estimate of a declared index's size in bytes, without building it. */
export const estimateSize = (
  index: AnyIndex,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      sql<{ size: number | string | bigint }>`
        SELECT hypopg_relation_size(indexrelid) AS size
        FROM hypopg_create_index(${createIndexSql(index)})`.pipe(
        Effect.map((rows) => Number(rows[0]?.size ?? 0)),
        Effect.ensuring(Effect.ignore(sql`SELECT hypopg_reset()`)),
      ),
    ),
  );
