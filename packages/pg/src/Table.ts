/**
 * `Table` from the core package, with `make` and `makeIn` declaring tables
 * of Postgres: their queries accept Postgres's own syntax (see `Dialect`), whatever
 * their column types. Everything else is re-exported as it is.
 */
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Table from "@thomasfosterau/effect-orm/Table";

export * from "@thomasfosterau/effect-orm/Table";

/** A table of Postgres. */
export type Of<T> = Table.OfDialect<T, "postgres">;

/** `Table.make`, for a table of Postgres. */
export const make = <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: TName,
  columns: B,
  constraints?: Parameters<typeof Table.make<TName, B>>[2],
): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
  Table.make(name, columns, constraints) as Of<Table.Table<TName, Table.BindColumns<TName, B>>>;

/** `Table.makeIn`, for a table of Postgres in a namespace. */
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
 * Declare a table built elsewhere (e.g. from core columns) to be of Postgres,
 * so its queries accept Postgres's own syntax. The same table at run time.
 */
export const of = <T extends Table.AnyTable>(table: T): Of<T> => table as Of<T>;
