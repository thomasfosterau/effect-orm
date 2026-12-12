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
  Table.make(name, columns, constraints) as Of<Table.Table<TName, Table.BindColumns<TName, B>>>;

/** `Table.makeIn`, for a table of SQLite in a namespace. */
export const makeIn =
  (namespace: string) =>
  <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
    name: TName,
    columns: B,
    constraints?: Parameters<typeof Table.make<TName, B>>[2],
  ): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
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
export const of = <T extends Table.AnyTable>(table: T): Of<T> => table as Of<T>;
