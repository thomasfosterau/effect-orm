/**
 * A typed client for one declared database.
 *
 *     const db = yield* Client.make(app)            // needs an SqlClient
 *     const rows = yield* db.select().from(users).where(eq(users.id, 1))
 *
 * The client's builders are bound to its connection, so queries need nothing
 * from the environment, and they only accept tables declared in its
 * database: `db.insert(events)` is a type error when `events` belongs to
 * another database.
 *
 * To share a client through your application, wrap it in a service:
 *
 *     class Db extends Context.Service<Db, Client.Client<typeof app>>()("app/Db") {
 *       static readonly layer = Layer.effect(Db, Client.make(app))
 *     }
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Connection } from "./Connection.ts";
import type * as Database from "./Database.ts";
import { type Dialect, postgres, sqlite } from "./Dialect.ts";
import {
  DeleteBuilder,
  InsertBuilder,
  SelectBuilder,
  type Selection,
  UpdateBuilder,
} from "./Query.ts";
import type * as Table from "./Table.ts";

export interface Client<D extends Database.AnyDatabase> {
  readonly database: D;
  /** The underlying `effect/sql` client, for anything the builders do not cover. */
  readonly sql: SqlClient.SqlClient;
  readonly dialect: Dialect;

  /**
   * `select()` returns whole rows (nested by table name once you join),
   * `select({ ... })` returns exactly the fields you ask for.
   */
  select(): SelectBuilder<undefined, Database.TableNames<D>>;
  select<const S extends Selection>(selection: S): SelectBuilder<S, Database.TableNames<D>>;
  selectDistinct(): SelectBuilder<undefined, Database.TableNames<D>>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, Database.TableNames<D>>;

  insert<T extends Table.AnyTable>(table: T & Database.InDatabase<T, D>): InsertBuilder<T>;
  update<T extends Table.AnyTable>(table: T & Database.InDatabase<T, D>): UpdateBuilder<T>;
  deleteFrom<T extends Table.AnyTable>(table: T & Database.InDatabase<T, D>): DeleteBuilder<T>;

  /** Run `effect` in a transaction. Nested calls become savepoints. */
  transaction<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R>;
}

export interface Options {
  /** Defaults to the dialect matching the SqlClient's driver. */
  readonly dialect?: Dialect;
}

const dialectFor = (driver: string): Dialect => (/pg|postgres/i.test(driver) ? postgres : sqlite);

/** Bind a client to the `SqlClient` in the environment. */
export const make = <D extends Database.AnyDatabase>(
  database: D,
  options?: Options,
): Effect.Effect<Client<D>, never, SqlClient.SqlClient> =>
  Effect.map(SqlClient.SqlClient, (sql) => fromSqlClient(database, sql, options));

export const fromSqlClient = <D extends Database.AnyDatabase>(
  database: D,
  sql: SqlClient.SqlClient,
  options?: Options,
): Client<D> => {
  const conn: Connection = { sql, dialect: options?.dialect ?? dialectFor(sql.driver) };
  return {
    database,
    sql,
    dialect: conn.dialect,
    select: (selection?: Selection) => new SelectBuilder(conn, selection, false),
    selectDistinct: (selection?: Selection) => new SelectBuilder(conn, selection, true),
    insert: (table: Table.AnyTable) => new InsertBuilder(conn, table),
    update: (table: Table.AnyTable) => new UpdateBuilder(conn, table),
    deleteFrom: (table: Table.AnyTable) => new DeleteBuilder(conn, table),
    transaction: sql.withTransaction,
  } as any;
};
