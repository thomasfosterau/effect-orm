// `@alchemy.run/sql` and `@effect/sql-libsql` (and @libsql/client
// underneath) are optional peers: value imports are deferred to the call so
// this package resolves without them installed.
import type { LibSQLConfig, LibSQLSource } from "@alchemy.run/sql/SQLite";
import { Client, type Database } from "@thomasfosterau/effect-orm";
import * as Effect from "effect/Effect";
import { importPeer } from "./internal/peer.ts";

export interface LibSQLOptions {
  /** Overrides for the underlying `@effect/sql-libsql` client, e.g. `intMode`. */
  readonly client?: LibSQLConfig;
}

/**
 * Open an effect-orm `Client` for a declared (SQLite) database over libSQL:
 * a Turso database, another libSQL server or a local `file:` database.
 *
 * Accepts the client returned by `Turso.Connect(db)`, or any
 * `{ url, authToken }`. Resolve it once at Construction phase and use it
 * from any handler:
 *
 * ```typescript
 * const conn = yield* Turso.Connect(Db);
 * const db = yield* EffectOrm.LibSQL(app, conn);
 *
 * fetch: Effect.gen(function* () {
 *   const rows = yield* db.select().from(users);
 * });
 * ```
 *
 * Running a query opens the client, at most once per execution, and it
 * closes when the execution settles. Deploy and plan-time evaluation never
 * connect.
 *
 * @binding
 */
export const LibSQL = Effect.fn("EffectOrm.LibSQL")(function* <
  D extends Database.AnyDatabase,
  E = never,
  R = never,
>(database: D, source: LibSQLSource<E, R>, options?: LibSQLOptions) {
  const SQL = yield* importPeer("@alchemy.run/sql/SQLite", () => import("@alchemy.run/sql/SQLite"));
  return yield* Client.make(
    Client.connect(database, { primary: SQL.LibSQL(source, options?.client) }),
  );
});
