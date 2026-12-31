/**
 * `Table` from the core package, with `make` and `makeIn` declaring tables
 * of Postgres: their queries accept Postgres's own syntax (see `Dialect`), whatever
 * their column types. Everything else is re-exported as it is.
 */
import * as Predicate from "effect/Predicate";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Option from "effect/Option";
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { Compiler, postgres } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { schemaRule } from "./Column.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import { definedEntries } from "@thomasfosterau/effect-orm/internal/defined";
import * as Order from "effect/Order";

export * from "@thomasfosterau/effect-orm/Table";

/** A table of Postgres. */
export type Of<T> = Table.OfDialect<T, "postgres">;

/** `Table.make`, for a table of Postgres. */
export const make = <
  const TName extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  name: TName,
  columns: B,
  constraints?: Parameters<typeof Table.make<TName, B>>[2],
): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
  // SAFETY: `Of` only marks the table as Postgres's at the type level.
  Table.make(name, columns, constraints) as Of<Table.Table<TName, Table.BindColumns<TName, B>>>;

/** `Table.makeIn`, for a table of Postgres in a namespace. */
export const makeIn =
  (namespace: string) =>
  <const TName extends string, const B extends globalThis.Record<string, AnyColumnBuilder>>(
    name: TName,
    columns: B,
    constraints?: Parameters<typeof Table.make<TName, B>>[2],
  ): Of<Table.Table<TName, Table.BindColumns<TName, B>>> =>
    // SAFETY: `Of` only marks the table as Postgres's at the type level.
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
export const of = <T extends Table.AnyTable>(table: T): Of<T> =>
  // SAFETY: `Of` only marks the table as Postgres's at the type level.
  table as Of<T>;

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
  if (Array.isReadonlyArrayEmpty(keys))
    throw new DeclarationError({
      message: `Table ${Table.meta(table).sqlName}: no partition keys`,
    });
  const compiler = new Compiler(postgres, true);
  const partition: PartitionBy = {
    // SAFETY: `method` is one of "range", "list" or "hash", whose upper case
    // `PartitionBy["method"]` lists.
    method: method.toUpperCase() as PartitionBy["method"],
    keys: keys.map((key) => {
      const expr = Predicate.isFunction(key) ? key(table) : key;
      const sql = compiler.node(expr.node, false);
      return expr.node._tag === "Column" ? sql : `(${sql})`;
    }),
  };
  const metaResult = Table.meta(table);
  return {
    ...table,
    [Table.TableTypeId]: {
      ...metaResult,
      options: { ...metaResult.options, partitionBy: partition },
    },
  };
};

/** How a table is partitioned, if it is. */
export const partitioning = (table: Table.AnyTable): Option.Option<PartitionBy> =>
  option<PartitionBy>(table, "partitionBy");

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
  options?: { readonly force?: boolean },
): T => {
  const metaResult = Table.meta(table);
  const rls: RowLevelSecurity = { force: options?.force !== false };
  return {
    ...table,
    [Table.TableTypeId]: {
      ...metaResult,
      options: { ...metaResult.options, rowLevelSecurity: rls },
    },
  };
};

/**
 * `unknown` for a table that may become one of Postgres (a portable table, or
 * one already of Postgres), `never` for a table of another dialect.
 */
export type Postgresable<T extends Table.AnyTable> = [
  Exclude<Table.Dialects<T>, "postgres">,
] extends [never]
  ? unknown
  : never;

const withOption = <T extends Table.AnyTable>(table: T, key: string, value: unknown): Of<T> => {
  const metaResult = Table.meta(table);
  const options = { ...metaResult.options };
  if (value === undefined) delete options[key];
  else options[key] = value;
  // SAFETY: the table keeps its type; only its storage options change.
  return { ...table, [Table.TableTypeId]: { ...metaResult, options } } as Of<T>;
};

const option = <A>(table: Table.AnyTable, key: string): Option.Option<A> =>
  // SAFETY: each key is written only by its own setter in this module, with an `A`.
  Option.fromUndefinedOr<A>(Table.meta(table).options?.[key] as A);

/**
 * Declare a table unlogged (`CREATE UNLOGGED TABLE`): writes skip the
 * write-ahead log, so they are faster, but the table is emptied after a
 * crash and is not replicated. For caches and staging data. The migrator
 * switches a table that exists with `SET LOGGED` / `SET UNLOGGED`.
 *
 *     const cache = Table.unlogged(Table.make("cache", { ... }))
 */
export const unlogged = <T extends Table.AnyTable>(
  table: T & Postgresable<T>,
  enabled: boolean = true,
): Of<T> => withOption(table, "unlogged", enabled ? true : undefined);

/** Whether a table is unlogged (see `unlogged`). */
export const isUnlogged = (table: Table.AnyTable): boolean =>
  Option.contains(option<boolean>(table, "unlogged"), true);

/**
 * A table's storage parameters (`WITH (...)`), e.g. `fillfactor` or the
 * `autovacuum_*` and `toast.*` settings. Names are Postgres's own; a value of
 * `undefined` leaves a parameter out.
 */
export interface StorageParameters {
  readonly fillfactor?: number;
  readonly toast_tuple_target?: number;
  readonly parallel_workers?: number;
  readonly autovacuum_enabled?: boolean;
  readonly autovacuum_vacuum_threshold?: number;
  readonly autovacuum_vacuum_scale_factor?: number;
  readonly autovacuum_analyze_threshold?: number;
  readonly autovacuum_analyze_scale_factor?: number;
  readonly autovacuum_vacuum_insert_threshold?: number;
  readonly autovacuum_vacuum_insert_scale_factor?: number;
  readonly autovacuum_vacuum_cost_delay?: number;
  readonly autovacuum_vacuum_cost_limit?: number;
  readonly autovacuum_freeze_min_age?: number;
  readonly autovacuum_freeze_max_age?: number;
  readonly autovacuum_freeze_table_age?: number;
  readonly log_autovacuum_min_duration?: number;
  readonly user_catalog_table?: boolean;
  readonly vacuum_index_cleanup?: "auto" | "on" | "off";
  readonly vacuum_truncate?: boolean;
  readonly "toast.autovacuum_enabled"?: boolean;
  readonly "toast.autovacuum_vacuum_threshold"?: number;
  readonly "toast.autovacuum_vacuum_scale_factor"?: number;
  readonly "toast.vacuum_index_cleanup"?: "auto" | "on" | "off";
  readonly "toast.vacuum_truncate"?: boolean;
}

/**
 * Set a table's storage parameters (`CREATE TABLE ... WITH (...)`). The
 * migrator changes them on a table that exists with `SET (...)` and
 * `RESET (...)`.
 *
 *     const events = Table.storage(Table.make("events", { ... }), {
 *       fillfactor: 70,
 *       autovacuum_vacuum_scale_factor: 0.05,
 *     })
 */
export const storage = <T extends Table.AnyTable>(
  table: T & Postgresable<T>,
  parameters: StorageParameters,
): Of<T> => {
  const set = Record.fromEntries(
    Array.sort(
      definedEntries(parameters),
      Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key),
    ).map(([key, value]) => [key, String(value)]),
  );
  return withOption(
    table,
    "storage",
    Array.isReadonlyArrayNonEmpty(Record.keys(set)) ? set : undefined,
  );
};

/** A table's storage parameters as SQL values, by name (see `storage`). */
export const storageOf = (table: Table.AnyTable): Readonly<globalThis.Record<string, string>> =>
  Option.getOrElse(option<globalThis.Record<string, string>>(table, "storage"), () => ({}));

/**
 * Put a table in a tablespace (`CREATE TABLE ... TABLESPACE name`). The
 * tablespace must exist: create it by hand, since `CREATE TABLESPACE` names a
 * directory on the server. The migrator moves a table that exists with
 * `SET TABLESPACE`, which rewrites it under an exclusive lock.
 */
export const tablespace = <T extends Table.AnyTable>(
  table: T & Postgresable<T>,
  name?: string,
): Of<T> => withOption(table, "tablespace", name);

/**
 * Declare that a table inherits from others (`CREATE TABLE ... INHERITS`):
 * reads of a parent also read its children's rows (`ONLY parent` reads its
 * own). Declare the parents' columns on the child too, with the same types:
 * Postgres merges them. The parents are created first, and the migrator
 * changes a table that exists with `INHERIT` / `NO INHERIT`.
 *
 * Constraints are inherited only in part: check and not-null constraints
 * are, primary keys, unique constraints and foreign keys are not.
 *
 *     const cities = Table.make("cities", { name: Column.text(), population: Column.integer() })
 *     const capitals = Table.inherits(
 *       Table.make("capitals", { name: Column.text(), population: Column.integer(), country: Column.text() }),
 *       [cities],
 *     )
 */
export const inherits = <T extends Table.AnyTable, const P extends ReadonlyArray<Table.AnyTable>>(
  table: T & Postgresable<T>,
  parents: { readonly [K in keyof P]: P[K] & Postgresable<P[K]> },
): Of<T> => {
  const names = parents.map((parent) => {
    const tableMeta = Table.meta(parent);
    return tableMeta.namespace === undefined
      ? [tableMeta.sqlName]
      : [tableMeta.namespace, tableMeta.sqlName];
  });
  const target = withOption(
    table,
    "inherits",
    Array.isReadonlyArrayNonEmpty(names) ? names : undefined,
  );
  return Table.requires(target, ...parents);
};

/** The parents a table inherits from, each as `[namespace?, name]` (see `inherits`). */
export const parentsOf = (table: Table.AnyTable): ReadonlyArray<ReadonlyArray<string>> =>
  Option.getOrElse(option<ReadonlyArray<ReadonlyArray<string>>>(table, "inherits"), () => []);

/** `MINVALUE` in a range partition's bound. */
export interface MinValue {
  readonly _tag: "MinValue";
}
/** `MAXVALUE` in a range partition's bound. */
export interface MaxValue {
  readonly _tag: "MaxValue";
}
/** `MINVALUE` in a range partition's bound: below every value. */
export const minValue: MinValue = { _tag: "MinValue" };
/** `MAXVALUE` in a range partition's bound: above every value. */
export const maxValue: MaxValue = { _tag: "MaxValue" };

/** A value in a partition's bound, as its column stores it. */
export type BoundValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Option.Option<string | number | bigint | boolean | Date>;

/**
 * Which rows a partition holds: a range of the partition keys (`from`
 * inclusive, `to` exclusive, one value per key), a list of values, a hash
 * bucket, or `"default"` for every row no other partition holds.
 */
export type PartitionBound =
  | {
      readonly from: ReadonlyArray<BoundValue | typeof minValue | typeof maxValue>;
      readonly to: ReadonlyArray<BoundValue | typeof minValue | typeof maxValue>;
    }
  | { readonly in: ReadonlyArray<BoundValue> }
  | { readonly modulus: number; readonly remainder: number }
  | "default";

/** A partition, as its snapshot stores it. */
export interface PartitionOf {
  /** The parent, as `[namespace?, name]`. */
  readonly parent: ReadonlyArray<string>;
  /** `FOR VALUES ...` or `DEFAULT`. */
  readonly bound: string;
}

const boundValue = (value: BoundValue | typeof minValue | typeof maxValue): string =>
  value === minValue
    ? "MINVALUE"
    : value === maxValue
      ? "MAXVALUE"
      : Option.isOption(value)
        ? Option.match(value, { onNone: () => "NULL", onSome: boundValue })
        : postgres.literal(value instanceof Date ? value.toISOString() : value);

const boundSql = (bound: PartitionBound): string => {
  if (bound === "default") return "DEFAULT";
  if ("in" in bound) return `FOR VALUES IN (${bound.in.map(boundValue).join(", ")})`;
  if ("modulus" in bound) {
    return `FOR VALUES WITH (MODULUS ${bound.modulus}, REMAINDER ${bound.remainder})`;
  }
  return `FOR VALUES FROM (${bound.from.map(boundValue).join(", ")}) TO (${bound.to.map(boundValue).join(", ")})`;
};

/**
 * Declare a table a partition of a partitioned table (`CREATE TABLE ...
 * PARTITION OF parent FOR VALUES ...`), holding the rows `bound` names.
 * Declare the parent's columns on it, with no keys or constraints: those come
 * from the parent, and the migrator refuses them here. Changes to the
 * columns are made on the parent, which passes them on, so the migrator
 * makes none on a partition. Querying a partition reads its rows alone.
 *
 * The parent is created first. A partition whose bound changes is detached
 * and attached again; a table that becomes a partition is attached, and
 * one that stops being one is detached and kept.
 *
 *     const events2026 = Table.partitionOf(
 *       Table.make("events_2026", { id: Column.bigint(), at: Column.timestamp() }),
 *       events,
 *       { from: [new Date("2026-01-01")], to: [new Date("2027-01-01")] },
 *     )
 *
 * Sub-partition a partition with `partitionBy`.
 */
export const partitionOf = <T extends Table.AnyTable, P extends Table.AnyTable>(
  table: T & Postgresable<T>,
  parent: P & Postgresable<P>,
  bound: PartitionBound,
): Of<T> => {
  const metaResult = Table.meta(parent);
  const value: PartitionOf = {
    parent:
      metaResult.namespace === undefined
        ? [metaResult.sqlName]
        : [metaResult.namespace, metaResult.sqlName],
    bound: boundSql(bound),
  };
  return Table.requires(withOption(table, "partitionOf", value), parent);
};

/** The partition a table is, if it is one (see `partitionOf`). */
export const partitionOfTable = (table: Table.AnyTable): Option.Option<PartitionOf> =>
  option<PartitionOf>(table, "partitionOf");
