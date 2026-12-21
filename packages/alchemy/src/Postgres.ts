// `@alchemy.run/sql` and `@effect/sql-pg` (and pg underneath) are optional
// peers: value imports are deferred to the call so this package resolves
// without them installed.
import type { PostgresConfig } from "@alchemy.run/sql/Postgres";
import { Client, type Database } from "@thomasfosterau/effect-orm";
import * as Effect from "effect/Effect";
import { importPeer } from "./internal/peer.ts";
import type * as Redacted from "effect/Redacted";

export interface PostgresOptions {
  /**
   * Overrides for the underlying `@effect/sql-pg` client: `prepare`, `ssl`,
   * pool limits and friends. The URL comes from `connectionString`.
   */
  readonly client?: Omit<PostgresConfig<never, never>, "url">;
}

/**
 * Open an effect-orm `Client` for a declared database over a Postgres
 * connection URL, through `@alchemy.run/sql`'s deferred `PgClient`.
 *
 * Resolve it once at Construction phase and use it from any handler:
 *
 * ```typescript
 * const hd = yield* Cloudflare.Hyperdrive.Connect(Hyperdrive);
 * const db = yield* EffectOrm.Postgres(app, hd.connectionString, {
 *   client: { prepare: false },
 * });
 *
 * fetch: Effect.gen(function* () {
 *   const rows = yield* db.select().from(users);
 * });
 * ```
 *
 * Queries are built without a connection. Running one opens the pool, at
 * most once per execution (a Worker event, a Durable Object call, a
 * Workflow run, a Lambda invocation), and the pool closes when that
 * execution settles. The connection string resolves then too, so deploy and
 * plan-time evaluation never connect.
 *
 * Behind a transaction-mode pooler such as Hyperdrive, turn named prepared
 * statements off with `client: { prepare: false }`.
 *
 * @binding
 */
export const Postgres = Effect.fn("EffectOrm.Postgres")(function* <
  D extends Database.AnyDatabase,
  E = never,
  R = never,
>(
  database: D,
  connectionString: Redacted.Redacted<string> | Effect.Effect<Redacted.Redacted<string>, E, R>,
  options?: PostgresOptions,
) {
  const SQL = yield* importPeer(
    "@alchemy.run/sql/Postgres",
    () => import("@alchemy.run/sql/Postgres"),
  );
  return yield* Client.make(
    Client.connect(database, {
      primary: SQL.Postgres({ ...options?.client, url: connectionString }),
    }),
  );
});
