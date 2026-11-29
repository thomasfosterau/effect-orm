/**
 * Table definitions:
 *
 *     const users = Table.make("users", {
 *       id: Column.integer().autoIncrement(),
 *       name: Column.text(),
 *       createdAt: Column.timestamp().named("created_at")
 *     })
 *
 *     Table.Select<typeof users>  // { readonly id: number; readonly name: string; readonly createdAt: DateTime.Utc }
 *     Table.selectSchema(users)   // the same row as an Effect Schema whose Encoded side is the
 *                                 // database row: { id: number; name: string; created_at: number }
 *
 * Because the derived schemas rename keys with `Schema.encodeKeys`, rows from
 * `SELECT *` decode directly and encoded inserts can go straight into
 * `sql.insert(...)`: no mapping layer.
 */
import * as Schema from "effect/Schema";
import type { AnyCodec, AnyColumnBuilder, ColumnBuilder, ColumnConfig } from "./Column.ts";

export const TableTypeId: unique symbol = Symbol.for("effect-orm/Table");
export type TableTypeId = typeof TableTypeId;

type Simplify<A> = { [K in keyof A]: A[K] } & {};

// ---------------------------------------------------------------------------
// Columns bound to a table
// ---------------------------------------------------------------------------

export interface Column<
  out TName extends string,
  out S extends AnyCodec,
  out NotNull extends boolean,
  out HasDefault extends boolean,
  out PrimaryKey extends boolean = false,
> {
  readonly _tag: "Column";
  /** The property key in the table definition. */
  readonly key: string;
  /** The column name in the database. */
  readonly name: string;
  readonly table: TName;
  /** The column's codec, without nullability. */
  readonly codec: S;
  /** The codec including nullability. */
  readonly schema: NotNull extends true ? S : Schema.NullOr<S>;
  readonly config: ColumnConfig;
  readonly _NotNull: NotNull;
  readonly _HasDefault: HasDefault;
  readonly _PrimaryKey: PrimaryKey;
}

export type AnyColumn = Column<string, AnyCodec, boolean, boolean, boolean>;

/** The decoded type of a column, including `null` for nullable columns. */
export type ColumnType<C> =
  C extends Column<any, infer S, infer NN, any, any>
    ? NN extends true
      ? S["Type"]
      : S["Type"] | null
    : never;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface TableMeta<Name extends string, Cols> {
  readonly name: Name;
  readonly columns: Cols;
}

export type Table<Name extends string, Cols> = Cols & {
  readonly [TableTypeId]: TableMeta<Name, Cols>;
};

export interface AnyTable {
  readonly [TableTypeId]: TableMeta<string, Record<string, AnyColumn>>;
}

export type Name<T extends AnyTable> = T[TableTypeId]["name"];
export type Columns<T extends AnyTable> = T[TableTypeId]["columns"];

export const meta = <T extends AnyTable>(table: T): T[TableTypeId] => table[TableTypeId];
export const isTable = (u: unknown): u is AnyTable =>
  typeof u === "object" && u !== null && TableTypeId in u;

type BindColumns<TName extends string, B> = {
  readonly [K in keyof B]: B[K] extends ColumnBuilder<infer S, infer NN, infer HD, infer PK>
    ? Column<TName, S, NN, HD, PK>
    : never;
};

export const make = <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: TName,
  columns: B,
): Table<TName, BindColumns<TName, B>> => {
  const bound: Record<string, AnyColumn> = {};
  for (const [key, builder] of Object.entries(columns)) {
    const config = builder.config;
    bound[key] = {
      _tag: "Column",
      key,
      name: config.name ?? key,
      table: name,
      codec: builder.schema,
      schema: config.notNull ? builder.schema : Schema.NullOr(builder.schema),
      config,
    } as unknown as AnyColumn;
  }
  return { ...bound, [TableTypeId]: { name, columns: bound } } as any;
};

/** The key of the primary key column (`never` if there is none). */
export type PrimaryKey<T extends AnyTable> = {
  [K in keyof Columns<T>]: Columns<T>[K] extends Column<any, any, any, any, true> ? K : never;
}[keyof Columns<T>];

/** The primary key column, if the table has exactly one. */
export const primaryKey = (table: AnyTable): AnyColumn | undefined => {
  const pks = Object.values(meta(table).columns).filter((c) => c.config.primaryKey);
  return pks.length === 1 ? pks[0] : undefined;
};

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

type IsOptionalOnInsert<C> =
  C extends Column<any, any, infer NN, infer HD, any> ? (NN extends true ? HD : true) : never;
type OptionalInsertKeys<Cols> = {
  [K in keyof Cols]: IsOptionalOnInsert<Cols[K]> extends true ? K : never;
}[keyof Cols];
type RequiredInsertKeys<Cols> = Exclude<keyof Cols, OptionalInsertKeys<Cols>>;

/** A decoded row. */
export type Select<T extends AnyTable> = Simplify<{
  readonly [K in keyof Columns<T>]: ColumnType<Columns<T>[K]>;
}>;

/** An insert payload: defaulted and nullable columns are optional. */
export type Insert<T extends AnyTable> = Simplify<
  { readonly [K in RequiredInsertKeys<Columns<T>>]: ColumnType<Columns<T>[K]> } & {
    readonly [K in OptionalInsertKeys<Columns<T>>]?: ColumnType<Columns<T>[K]>;
  }
>;

/** A partial update payload. */
export type Update<T extends AnyTable> = Simplify<{
  readonly [K in keyof Columns<T>]?: ColumnType<Columns<T>[K]>;
}>;

// ---------------------------------------------------------------------------
// Derived Effect Schemas (the drizzle-zod idea, but native)
// ---------------------------------------------------------------------------

type SchemaOf<C> = C extends { readonly schema: infer S extends AnyCodec } ? S : never;
type ColumnNames<Cols> = {
  readonly [K in keyof Cols]: Cols[K] extends { readonly name: infer N } ? N : never;
};

type SelectFields<Cols> = { readonly [K in keyof Cols]: SchemaOf<Cols[K]> };
type InsertFields<Cols> = {
  readonly [K in keyof Cols]: IsOptionalOnInsert<Cols[K]> extends true
    ? Schema.optionalKey<SchemaOf<Cols[K]>>
    : SchemaOf<Cols[K]>;
};
type UpdateFields<Cols> = { readonly [K in keyof Cols]: Schema.optionalKey<SchemaOf<Cols[K]>> };

/** A struct whose decoded keys are property keys and whose encoded keys are column names. */
export type RowSchema<Fields extends Schema.Struct.Fields> = Schema.Codec<
  Schema.Struct<Fields>["Type"],
  any,
  never,
  never
>;

const isOptionalOnInsert = (c: AnyColumn) =>
  !c.config.notNull ||
  c.config.autoIncrement ||
  c.config.defaultValue !== undefined ||
  c.config.defaultSql !== undefined ||
  c.config.defaultFn !== undefined;

const struct = (table: AnyTable, f: (c: AnyColumn) => Schema.Top): AnyCodec => {
  const fields: Record<string, Schema.Top> = {};
  const names: Record<string, string> = {};
  for (const [k, c] of Object.entries(meta(table).columns)) {
    fields[k] = f(c);
    if (c.name !== k) names[k] = c.name;
  }
  return Schema.Struct(fields).pipe(Schema.encodeKeys(names)) as unknown as AnyCodec;
};

/** The decoded row. Its `Encoded` side is the database row, keyed by column name. */
export const selectSchema = <T extends AnyTable>(table: T): RowSchema<SelectFields<Columns<T>>> =>
  struct(table, (c) => c.schema);

/** The insert payload, e.g. to validate an HTTP request body. */
export const insertSchema = <T extends AnyTable>(table: T): RowSchema<InsertFields<Columns<T>>> =>
  struct(table, (c) => (isOptionalOnInsert(c) ? Schema.optionalKey(c.schema) : c.schema));

/** A partial update payload. */
export const updateSchema = <T extends AnyTable>(table: T): RowSchema<UpdateFields<Columns<T>>> =>
  struct(table, (c) => Schema.optionalKey(c.schema));

/** Column names keyed by property, e.g. `{ createdAt: "created_at" }`. */
export const columnNames = <T extends AnyTable>(table: T): ColumnNames<Columns<T>> => {
  const out: Record<string, string> = {};
  for (const [k, c] of Object.entries(meta(table).columns)) out[k] = c.name;
  return out as any;
};
