/**
 * The `node:sqlite` driver, with extension loading. Import it from
 * `@thomasfosterau/effect-orm-sqlite/Client`: the package root leaves it out
 * so that it loads on Workers and D1, and `@effect/sql-sqlite-node` is an
 * optional peer dependency.
 */
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Database } from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import * as Array from "effect/Array";

export { SqliteClient };

export interface Config extends SqliteClient.SqliteClientConfig {
  /**
   * Extensions to load into the connection when it opens: extension values,
   * or databases whose declared extensions to load. Built-in extensions
   * load nothing.
   *
   *     Sqlite.layer({ filename: "app.db", extensions: [app] })
   */
  readonly extensions?: ReadonlyArray<Extension.AnyExtension | Database.AnyDatabase>;
}

/**
 * A `SqlClient` layer for `Client.make`, backed by `node:sqlite`, with the
 * given extensions loaded.
 */
export const layer = (
  config: Config,
): Layer.Layer<SqliteClient.SqliteClient | SqlClient.SqlClient, SqlError> => {
  const { extensions, ...options } = config;
  const base = SqliteClient.layer(options);
  if (!extensions || Array.isReadonlyArrayEmpty(extensions)) return base;
  return Layer.effectDiscard(
    Effect.flatMap(SqliteClient.SqliteClient, (client) =>
      Extension.loadInto(client, ...extensions),
    ),
  ).pipe(Layer.provideMerge(base));
};
