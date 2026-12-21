// `@alchemy.run/cloudflare` is an optional peer: its value import is
// deferred to the call so this package resolves without it.
import type { D1Config, D1DatabaseSource } from "@alchemy.run/cloudflare/D1/SQL";
import { Client, type Database } from "@thomasfosterau/effect-orm";
import * as Effect from "effect/Effect";
import { importPeer } from "./internal/peer.ts";

export interface D1Options {
  /** Overrides for the underlying `@effect/sql-d1` client. */
  readonly client?: D1Config;
}

/**
 * Open an effect-orm `Client` for a declared (SQLite) database over a
 * Cloudflare D1 binding.
 *
 * Accepts the client returned by `Cloudflare.D1.QueryDatabase(db)`, or its
 * `raw` effect. Resolve it once at Construction phase and use it from any
 * handler:
 *
 * ```typescript
 * const d1 = yield* Cloudflare.D1.QueryDatabase(Db);
 * const db = yield* EffectOrm.D1(app, d1);
 *
 * fetch: Effect.gen(function* () {
 *   const rows = yield* db.select().from(users);
 * });
 * ```
 *
 * Running a query resolves the binding; the `D1Client` over it is built at
 * most once per execution and released when the execution settles. Deploy
 * and plan-time evaluation never touch D1.
 *
 * D1 has no interactive transactions: `db.transaction(...)` dies there, as
 * it does with `@effect/sql-d1` directly.
 *
 * @binding
 */
export const D1 = Effect.fn("EffectOrm.D1")(function* <
  D extends Database.AnyDatabase,
  E = never,
  R = never,
>(database: D, source: D1DatabaseSource<E, R>, options?: D1Options) {
  const SQL = yield* importPeer(
    "@alchemy.run/cloudflare/D1/SQL",
    () => import("@alchemy.run/cloudflare/D1/SQL"),
  );
  return yield* Client.make(Client.connect(database, { primary: SQL.D1(source, options?.client) }));
});
