/**
 * `Table` from the core package, with `make` and `makeIn` declaring tables
 * of Postgres: their queries accept Postgres's own syntax (see `Dialect`), whatever
 * their column types. Everything else is re-exported as it is.
 */
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { Compiler, postgres } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { schemaRule } from "./Column.ts";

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
 * `Table.fromSchema`, for a table of Postgres: fields with no portable column
 * may be UUIDs, `Date`s, bytes and JSON documents (see `Column.schemaRule`).
 */
export const fromSchema: Table.FromSchemaFn<"postgres"> = Table.fromSchemaWith(
  "postgres",
  schemaRule,
);

/** `Table.fromModel`, for a table of Postgres, with `fromSchema`'s columns. */
export const fromModel: Table.FromModelFn<"postgres"> = Table.fromModelWith("postgres", schemaRule);

/**
 * Declare a table built elsewhere (e.g. from core columns) to be of Postgres,
 * so its queries accept Postgres's own syntax. The same table at run time.
 */
export const of = <T extends Table.AnyTable>(table: T): Of<T> => table as Of<T>;

/** How a partitioned table splits its rows, as its snapshot stores it. */
export interface PartitionBy {
  readonly method: "RANGE" | "LIST" | "HASH";
  /** Each key as SQL: a column, or an expression in parentheses. */
  readonly keys: ReadonlyArray<string>;
}

/**
 * Declare a table partitioned (`CREATE TABLE ... PARTITION BY RANGE (key)`):
 * a parent that holds no rows itself, with partitions to hold them. Create
 * the partitions with a partition manager such as `PgPartman.parent`, or
 * TimescaleDB, or by hand. A partitioned table's primary key and unique
 * constraints must include every partition key.
 *
 *     const events = Table.partitionBy(
 *       Table.make("events", { id: Column.bigint(), at: Column.timestamp(), ... },
 *         (t) => [Constraint.primaryKey({ columns: [t.id, t.at] })]),
 *       "range",
 *       [(t) => t.at],
 *     )
 *
 * Partitioning a table that exists, or changing how, needs a hand-written
 * migration: the migrator refuses it.
 */
export const partitionBy = <T extends Table.AnyTable>(
  table: T,
  method: "range" | "list" | "hash",
  keys: ReadonlyArray<
    Expr<unknown, Table.Scope<T>> | ((table: T) => Expr<unknown, Table.Scope<T>>)
  >,
): T => {
  if (keys.length === 0) throw new Error(`Table ${Table.meta(table).sqlName}: no partition keys`);
  const c = new Compiler(postgres, true);
  const partition: PartitionBy = {
    method: method.toUpperCase() as PartitionBy["method"],
    keys: keys.map((k) => {
      const e = typeof k === "function" ? k(table) : k;
      const sql = c.node(e.node, false);
      return e.node._tag === "Column" ? sql : `(${sql})`;
    }),
  };
  const m = Table.meta(table);
  return {
    ...table,
    [Table.TableTypeId]: { ...m, options: { ...m.options, partitionBy: partition } },
  } as T;
};

/** How a table is partitioned, or `undefined`. */
export const partitioning = (table: Table.AnyTable): PartitionBy | undefined =>
  Table.meta(table).options?.["partitionBy"] as PartitionBy | undefined;

/** A table's row-level security, as its snapshot stores it. */
export interface RowLevelSecurity {
  /** `FORCE ROW LEVEL SECURITY`: the table's owner is held to the policies too. */
  readonly force: boolean;
}

/**
 * Turn on row-level security (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY`):
 * only rows a policy (`Policy.make`) allows are visible and writable, except
 * to superusers and roles with `BYPASSRLS`. With no policies, nothing is.
 *
 * The table's owner is held to the policies too (`FORCE ROW LEVEL
 * SECURITY`), since the migrator and often the application connect as the
 * owner. `force: false` lets the owner bypass them, as Postgres does by
 * default.
 *
 *     const posts = Table.rowLevelSecurity(Table.make("posts", { ... }))
 */
export const rowLevelSecurity = <T extends Table.AnyTable>(
  table: T,
  options?: { readonly force?: boolean | undefined },
): T => {
  const m = Table.meta(table);
  const rls: RowLevelSecurity = { force: options?.force !== false };
  return {
    ...table,
    [Table.TableTypeId]: { ...m, options: { ...m.options, rowLevelSecurity: rls } },
  } as T;
};
