/**
 * Materialized views, defined with the query builder like `View.make`:
 *
 *     const blockDocuments = MaterializedView.make("block_documents", (q) =>
 *       q.select({ id: nodes.id, title: nodes.title }).from(nodes).where(eq(nodes.kind, "block")),
 *     )
 *     const byId = Index.make("block_documents_id_idx", blockDocuments, [blockDocuments.id], {
 *       unique: true,
 *     })
 *
 *     yield* MaterializedView.refresh(blockDocuments, { concurrently: true })
 *
 * The migrator creates one after the tables it reads (then its indexes),
 * and drops and recreates it, with its indexes, when its query or those
 * tables' columns change. It is selectable like a view and cannot be
 * written to.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Table, View } from "@thomasfosterau/effect-orm";

export interface MaterializedViewDefinition {
  readonly sql: string;
  readonly withNoData?: true;
}

export interface Options extends View.ViewOptions {
  /** Create it empty (`WITH NO DATA`): it cannot be read until the first refresh. */
  readonly withNoData?: boolean;
}

export type Make = <const Name extends string, Q extends View.AnyQuery>(
  name: Name,
  define: View.Define<Q>,
  options?: Options,
) => View.View<Name, View.RowOf<Q>>;

const build =
  (namespace: Option.Option<string>): Make =>
  (name, define, options) =>
    View.unsafeMake({
      kind: "materializedView",
      namespace,
      name,
      define,
      options: Option.fromUndefinedOr(options),
      definition: options?.withNoData ? { withNoData: true } : {},
    });

/** A materialized view, typed like `View.make`. */
export const make: Make = build(Option.none());

/** `make`, in a Postgres schema. `PgSchema.make("core").materializedView(...)` calls it. */
export const makeIn = (namespace: string): Make => build(Option.some(namespace));

/** `REFRESH MATERIALIZED VIEW`. `concurrently` needs a unique index on the view. */
export const refresh = (
  view: Table.AnyTable,
  options?: { readonly concurrently?: boolean },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const tableMeta = Table.meta(view);
    return Effect.asVoid(
      sql.unsafe(
        `REFRESH MATERIALIZED VIEW${options?.concurrently ? " CONCURRENTLY" : ""} ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(tableMeta.namespace), tableMeta.sqlName)}`,
      ),
    );
  });
