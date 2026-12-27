/**
 * How this package opens a connection from `Credentials`: `@effect/sql-pg`
 * with verified TLS, by default. Replace it to tune the client, or in tests
 * to point at a local database:
 *
 *     effect.pipe(Effect.provideService(Connector.Connector, (credentials, options) => ...))
 */
import * as Context from "effect/Context";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { PgClient } from "@effect/sql-pg";
import type { PgClientConfig } from "@effect/sql-pg/PgClient";
import type * as Credentials from "./Credentials.ts";
import { port, username } from "./internal/address.ts";

/** Driver settings besides where to connect and as whom. */
export type ClientOptions = Omit<
  PgClientConfig,
  "url" | "host" | "port" | "username" | "password" | "database" | "path" | "stream"
> & {
  readonly maxConnections?: number;
  readonly minConnections?: number;
};

export interface ConnectOptions extends Credentials.UrlOptions {
  readonly client?: ClientOptions;
}

export type Connect = (
  credentials: Credentials.Credentials,
  options: ConnectOptions,
) => Effect.Effect<SqlClient.SqlClient, SqlError, Scope.Scope>;

/** `PgClient` settings for a connection to PlanetScale. */
export const pgConfig = (credentials: Credentials.Credentials, options: ConnectOptions) => ({
  ssl: true,
  // PgBouncer in transaction mode may not keep named prepared statements.
  ...definedKeys({ prepare: options.pooled ? false : undefined }),
  ...options.client,
  host: credentials.host,
  port: port(options),
  username: username(credentials, options.target),
  password: credentials.password,
  database: credentials.database,
});

export const pg: Connect = (credentials, options) =>
  PgClient.make(pgConfig(credentials, options)).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
  );

export const Connector = Context.Reference<Connect>("effect-orm-planetscale/Connector", {
  defaultValue: () => pg,
});
