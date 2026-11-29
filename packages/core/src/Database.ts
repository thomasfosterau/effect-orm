/**
 * Database declarations.
 *
 * A database is a name plus the tables that live in it. Declaring one lets
 * a single program talk to several databases (an app database, an analytics
 * database, a tenant database...) without mixing their tables up:
 *
 *     export const app = Database.make("app", { users, posts })
 *     export const analytics = Database.make("analytics", { events })
 *
 * A `Client` (see `Client.ts`) is built from a declaration and only accepts
 * that database's tables, and migrations (`@effect-orm/sqlite/Migrator`)
 * track schema state per declared database.
 */
import type * as Table from "./Table.ts";
import * as TableModule from "./Table.ts";

export const TypeId: unique symbol = Symbol.for("effect-orm/Database");
export type TypeId = typeof TypeId;

export type Tables = Record<string, Table.AnyTable>;

export interface Database<Name extends string, T extends Tables> {
  readonly [TypeId]: TypeId;
  readonly name: Name;
  readonly tables: T;
}

export type AnyDatabase = Database<string, Tables>;

/** The SQL names of every table in the database (aliases share their table's name). */
export type TableNames<D extends AnyDatabase> = {
  [K in keyof D["tables"]]: Table.SqlName<D["tables"][K]>;
}[keyof D["tables"]];

/** Fails to type check unless `T` belongs to `D`. */
export type InDatabase<T extends Table.AnyTable, D extends AnyDatabase> =
  Table.SqlName<T> extends TableNames<D>
    ? unknown
    : `Table "${Table.SqlName<T>}" is not part of database "${D["name"]}".`;

export const make = <const Name extends string, const T extends Tables>(
  name: Name,
  tables: T,
): Database<Name, T> => {
  const seen = new Set<string>();
  for (const table of Object.values(tables)) {
    const m = TableModule.meta(table);
    if (m.name !== m.sqlName)
      throw new Error(`Database "${name}": declare "${m.sqlName}", not its alias "${m.name}"`);
    if (seen.has(m.sqlName))
      throw new Error(`Database "${name}": table "${m.sqlName}" is declared twice`);
    seen.add(m.sqlName);
  }
  return { [TypeId]: TypeId, name, tables };
};

export const isDatabase = (u: unknown): u is AnyDatabase =>
  typeof u === "object" && u !== null && TypeId in u;
