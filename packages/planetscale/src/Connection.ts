/**
 * Connect a declared database to PlanetScale, replicas included:
 *
 *     class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *
 *     const DbLive = Db.layer({
 *       app: Connection.config(credentials, { replicas: true, pooled: true }),
 *     })
 *
 * Writes, transactions and `Db.primary` go to the primary; other reads go
 * to replicas, with read-your-writes inside a `Db.request`. PlanetScale
 * routes a connection by its username (`<role>.<branch>|replica`), and only
 * direct connections (port 5432) reach replicas, so replicas are never
 * pooled through PgBouncer even when the primary is.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Client } from "@thomasfosterau/effect-orm";
import * as Connector from "./Connector.ts";
import type * as Credentials from "./Credentials.ts";
import { defined } from "@thomasfosterau/effect-orm/internal/defined";

export interface ConfigOptions {
  /**
   * `true` for one client whose connections each go to some replica
   * (`|replica`); a list of stable replica tokens (`r-...`) for one client
   * per replica; `false` (the default) for none.
   */
  readonly replicas?: boolean | ReadonlyArray<string>;
  /** Connect to the primary through PgBouncer (port 6432). */
  readonly pooled?: boolean;
  /** Driver settings for every client. */
  readonly client?: Connector.ClientOptions;
}

/** A client layer for one target. */
export const layer = (
  credentials: Credentials.Credentials,
  options: Connector.ConnectOptions = {},
): Layer.Layer<SqlClient.SqlClient, SqlError> =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const connect = yield* Connector.Connector;
      return yield* connect(credentials, options);
    }),
  );

/** `Db.layer`'s entry for a database on PlanetScale. */
export const config = (
  credentials: Credentials.Credentials,
  options: ConfigOptions = {},
): Client.DatabaseConfig<SqlError> => {
  const replicas: ReadonlyArray<Credentials.Target> =
    options.replicas === true
      ? ["replica"]
      : options.replicas === undefined || options.replicas === false
        ? []
        : options.replicas.map((replica) => ({ replica }));
  return {
    primary: layer(
      credentials,
      defined<Connector.ConnectOptions>({
        target: "primary",
        pooled: options.pooled ?? false,
        client: options.client,
      }),
    ),
    replicas: replicas.map((target) =>
      layer(credentials, defined<Connector.ConnectOptions>({ target, client: options.client })),
    ),
  };
};
