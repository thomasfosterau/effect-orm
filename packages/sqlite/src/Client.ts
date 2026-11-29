/**
 * The SQLite driver, re-exported so applications depend on one package.
 */
import { SqliteClient } from "@effect/sql-sqlite-node";

export { SqliteClient };

/** A `SqlClient` layer for `Client.make`, backed by `node:sqlite`. */
export const layer = SqliteClient.layer;
