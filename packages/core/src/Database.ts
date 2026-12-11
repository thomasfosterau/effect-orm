/**
 * Database declarations.
 *
 * A database is a name plus the schema objects that live in it: tables,
 * views, indexes, and whatever else a dialect offers (enum types, functions,
 * triggers...). Declaring one lets a program talk to several databases
 * without mixing their tables up:
 *
 *     export const app = Database.make("app", { users, posts, publishedPosts, usersByEmail })
 *     export const analytics = Database.make("analytics", { events })
 *
 * A `Client` (see `Client.ts`) is built from one or more declarations and
 * routes each query to the database that declares its table. Migrators
 * track schema state per declared database.
 */
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import type { ViewTypeId } from "./View.ts";

export const TypeId: unique symbol = Symbol.for("effect-orm/Database");
export type TypeId = typeof TypeId;

/** Tables, views and other schema objects, keyed however you like. */
export type Objects = Record<string, object>;

type TablesOf<O> = { readonly [K in keyof O as O[K] extends Table.AnyTable ? K : never]: O[K] };

export interface Database<Name extends string, O extends Objects> {
  readonly [TypeId]: TypeId;
  readonly name: Name;
  /** Everything declared in the database. */
  readonly objects: O;
  /** The tables and views among `objects`. */
  readonly tables: TablesOf<O>;
}

export type AnyDatabase = Database<string, Objects>;

/** The SQL names of every table and view in `D` (aliases share their table's name). */
export type TableNames<D extends AnyDatabase> = {
  [K in keyof D["tables"]]: D["tables"][K] extends Table.AnyTable
    ? Table.SqlName<D["tables"][K]>
    : never;
}[keyof D["tables"]];

/** The databases among `Dbs` that declare `T`. */
export type Owning<T extends Table.AnyTable, Dbs extends AnyDatabase> = Dbs extends AnyDatabase
  ? Table.SqlName<T> extends TableNames<Dbs>
    ? Dbs
    : never
  : never;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/** Fails to type check unless exactly one of `Dbs` declares `T`. */
export type Routable<T extends Table.AnyTable, Dbs extends AnyDatabase> = [Owning<T, Dbs>] extends [
  never,
]
  ? `Table "${Table.SqlName<T>}" is not part of database "${Dbs["name"]}".`
  : IsUnion<Owning<T, Dbs>> extends true
    ? `Table "${Table.SqlName<T>}" is declared in more than one database. Use client.databases.${Owning<T, Dbs>["name"]}.`
    : unknown;

/** Like `Routable`, and also rejects views. */
export type Writable<T extends Table.AnyTable, Dbs extends AnyDatabase> = T extends {
  readonly [ViewTypeId]: unknown;
}
  ? `"${Table.SqlName<T>}" is a view, which cannot be written to.`
  : Routable<T, Dbs>;

export const make = <const Name extends string, const O extends Objects>(
  name: Name,
  objects: O,
): Database<Name, O> => {
  const seen = new Set<string>();
  const tables: Record<string, Table.AnyTable> = {};
  for (const [key, object] of Object.entries(objects)) {
    let id: string;
    if (Table.isTable(object)) {
      const m = Table.meta(object);
      if (m.name !== m.sqlName) {
        throw new Error(`Database "${name}": declare "${m.sqlName}", not its alias "${m.name}"`);
      }
      tables[key] = object;
      id = `relation:${Table.qualifiedName(object)}`;
    } else if (SchemaObject.isSchemaObject(object)) {
      const o = SchemaObject.get(object);
      id = `${o.kind}:${o.namespace === undefined ? o.name : `${o.namespace}.${o.name}`}`;
    } else {
      throw new Error(`Database "${name}": "${key}" is not a table or schema object`);
    }
    if (seen.has(id)) throw new Error(`Database "${name}": ${id} is declared twice`);
    seen.add(id);
  }
  return { [TypeId]: TypeId, name, objects, tables: tables as TablesOf<O> };
};

export const isDatabase = (u: unknown): u is AnyDatabase =>
  typeof u === "object" && u !== null && TypeId in u;
