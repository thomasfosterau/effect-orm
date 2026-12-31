/**
 * `Index` from the core package, with `buildConcurrently` for building a
 * Postgres index without blocking writes. Everything else is re-exported
 * as it is.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { postgres } from "@thomasfosterau/effect-orm/Dialect";
import * as Migration from "@thomasfosterau/effect-orm/Migration";
import * as SchemaObject from "@thomasfosterau/effect-orm/SchemaObject";

export * from "@thomasfosterau/effect-orm/TableIndex";

/** The `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statement for an index. */
export const concurrentlySql = (
  index: SchemaObject.SchemaObject & { readonly name: string },
): string => {
  const objectSnapshot = SchemaObject.snapshot(index, {
    dialect: postgres,
    keyOf: () => "",
    relationKey: (name) => `table:${name}`,
  });
  const create = Array.getUnsafe(Migration.defaultKinds(postgres).index.create(objectSnapshot), 0);
  return create.replace(
    /^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/,
    "CREATE $1INDEX CONCURRENTLY IF NOT EXISTS ",
  );
};

/**
 * Build an index with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`: writes to
 * its table go on while it is built. Postgres refuses this in a
 * transaction, so it runs outside the migration: run it before migrating,
 * on an index declared `{ concurrently: true }`, whose migration then
 * creates it `IF NOT EXISTS` and does nothing.
 *
 * A build that fails leaves an invalid index behind, which this drops
 * (`DROP INDEX CONCURRENTLY`) before failing.
 *
 *     yield* Index.buildConcurrently(postsByAuthor)
 *     yield* Migrator.apply(app)
 */
export const buildConcurrently = (
  index: SchemaObject.SchemaObject & { readonly name: string },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const name = SchemaObject.get(index).name;
    const quoted = postgres.quote(name);
    yield* sql
      .unsafe(concurrentlySql(index))
      .pipe(
        Effect.tapError(() =>
          Effect.ignore(sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted}`)),
        ),
      );
    // IF NOT EXISTS keeps an invalid index left by an earlier failed build: rebuild it.
    const [row] = yield* sql.unsafe<{ valid: boolean }>(
      `SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)`,
      [quoted],
    ).withoutTransform;
    if (row && !row.valid) {
      yield* sql.unsafe(`REINDEX INDEX CONCURRENTLY ${quoted}`);
    }
  });
