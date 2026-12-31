/**
 * `Table` from the core package, with `make` and `makeIn` declaring tables
 * of SQLite: their queries accept SQLite's own syntax (see `Dialect`), whatever
 * their column types. Everything else is re-exported as it is.
 */
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { schemaRule } from "./Column.ts";

export * from "@thomasfosterau/effect-orm/Table";

/** A table of SQLite. */
export type Of<T> = Table.OfDialect<T, "sqlite">;

/** `Table.make`, for a table of SQLite. */
export const make = <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: TName,
  columns: B,
  constraints?: Parameters<typeof Table.make<TName, B>>[2],
): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
  // SAFETY: `Of` only marks the table as SQLite's at the type level.
  Table.make(name, columns, constraints) as Of<Table.Table<TName, Table.BindColumns<TName, B>>>;

/** `Table.makeIn`, for a table of SQLite in a namespace. */
export const makeIn =
  (namespace: string) =>
  <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
    name: TName,
    columns: B,
    constraints?: Parameters<typeof Table.make<TName, B>>[2],
  ): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
    // SAFETY: `Of` only marks the table as SQLite's at the type level.
    Table.makeIn(namespace)(name, columns, constraints) as Of<
      Table.Table<TName, Table.BindColumns<TName, B>>
    >;

/**
 * `Table.fromSchema`, for a table of SQLite: fields with no portable column
 * may be bytes and JSON documents (see `Column.schemaRule`).
 */
export const fromSchema: Table.FromSchemaFn<"sqlite"> = Table.fromSchemaWith("sqlite", schemaRule);

/** `Table.fromModel`, for a table of SQLite, with `fromSchema`'s columns. */
export const fromModel: Table.FromModelFn<"sqlite"> = Table.fromModelWith("sqlite", schemaRule);

/**
 * Declare a table built elsewhere (e.g. from core columns) to be of SQLite,
 * so its queries accept SQLite's own syntax. The same table at run time.
 */
export const of = <T extends Table.AnyTable>(table: T): Of<T> =>
  // SAFETY: `Of` only marks the table as SQLite's at the type level.
  table as Of<T>;

/**
 * `unknown` for a table that may become one of SQLite (a portable table, or
 * one already of SQLite), `never` for a table of another dialect.
 */
export type Sqliteable<T extends Table.AnyTable> = [Exclude<Table.Dialects<T>, "sqlite">] extends [
  never,
]
  ? unknown
  : never;

const withOption = <T extends Table.AnyTable>(table: T, key: string, on: boolean): Of<T> => {
  const metaResult = Table.meta(table);
  const options = { ...metaResult.options };
  if (on) options[key] = true;
  else delete options[key];
  // SAFETY: the table keeps its type; only its options change.
  return { ...table, [Table.TableTypeId]: { ...metaResult, options } } as Of<T>;
};

/**
 * Declare a table `STRICT`: SQLite refuses a value of the wrong type for a
 * column instead of storing it as it is. A strict table's columns take one
 * of SQLite's own types, so each column's type is written as the type its
 * affinity gives (`INTEGER`, `REAL`, `TEXT`, `BLOB`, or `ANY` for numeric
 * columns such as booleans and decimals). Making a table strict, or not, on
 * a table that exists rebuilds it.
 *
 *     const scores = Table.strict(Table.make("scores", { ... }))
 */
export const strict = <T extends Table.AnyTable>(
  table: T & Sqliteable<T>,
  enabled: boolean = true,
): Of<T> => withOption(table, "strict", enabled);

/**
 * Declare a table `WITHOUT ROWID`: rows are stored in the primary key's
 * order, with no hidden rowid. Smaller and faster for tables with a
 * non-integer or composite primary key; it needs a primary key, and
 * `AUTOINCREMENT` is unavailable. Changing it on a table that exists
 * rebuilds it.
 */
export const withoutRowid = <T extends Table.AnyTable>(
  table: T & Sqliteable<T>,
  enabled: boolean = true,
): Of<T> => withOption(table, "withoutRowid", enabled);

/** Whether a table is `STRICT` (see `strict`). */
export const isStrict = (table: Table.AnyTable): boolean =>
  Table.meta(table).options?.["strict"] === true;

/** Whether a table is `WITHOUT ROWID` (see `withoutRowid`). */
export const isWithoutRowid = (table: Table.AnyTable): boolean =>
  Table.meta(table).options?.["withoutRowid"] === true;
