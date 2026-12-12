/**
 * Table definitions, in the style of Drizzle's `sqliteTable`:
 *
 *     const users = Table.make("users", {
 *       id: Column.integer().autoIncrement(),
 *       name: Column.text(),
 *       bio: Column.text().nullable()
 *     })
 *
 *     users.name                 // Column<"users", ...>, also an Expr<string, "users">
 *     Table.Select<typeof users> // { readonly id: number; readonly name: string; readonly bio: string | null }
 *     Table.selectSchema(users)  // the same row, as an Effect Schema
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Model from "effect/schema/Model";
import type * as VariantSchema from "effect/schema/VariantSchema";
import {
  type AnyColumnBuilder,
  type ColumnBuilder,
  type ColumnConfig,
  type FromSchema as ColumnFromSchema,
  fromSchemaWith as columnFromSchemaWith,
  type ReferentialAction,
  type SchemaRule,
  type Target,
  type Unsupported,
} from "./Column.ts";
import type { AnyConstraint, Check, Constraint, KeyColumn } from "./Constraint.ts";
import { type AnyCodec, type Expr, ExprTypeId, type ExprType, type Node, raw } from "./Expr.ts";
import type * as Dialect from "./Dialect.ts";
import type * as Requirement from "./Requirement.ts";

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
  out Generated extends boolean = false,
  out Ref = never,
  out Def = unknown,
> extends Expr<NotNull extends true ? S["Type"] : S["Type"] | null, TName> {
  readonly _tag: "Column";
  /** The property key in the table definition. */
  readonly key: string;
  /** The column name in the database. */
  readonly name: string;
  /** The table name, or alias, this column is bound to. */
  readonly table: TName;
  /** The Postgres schema of the column's table, if not the default one. */
  readonly namespace: string | undefined;
  /** The column's codec, without nullability. */
  readonly codec: S;
  readonly schema: NotNull extends true ? S : Schema.NullOr<S>;
  readonly config: ColumnConfig;
  readonly _NotNull: NotNull;
  readonly _HasDefault: HasDefault;
  readonly _PrimaryKey: PrimaryKey;
  readonly _Generated: Generated;
  /** The column this one references, if it is a foreign key (see `Relation`). */
  readonly _Ref: Ref;
  /** The column definitions of the column's table, to recover its table type (see `Of`). */
  readonly _Def: Def;
}

export type AnyColumn = Column<string, AnyCodec, boolean, boolean, boolean, boolean, unknown>;

/** The decoded type of a column, including `null` for nullable columns. */
export type ColumnType<C> = C extends Expr<infer T, any> ? T : never;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface TableMeta<Name extends string, Cols, SqlName extends string = Name> {
  /** The name used to qualify columns: the table name, or its alias. */
  readonly name: Name;
  /** The table's real name in the database (the same for an alias). */
  readonly sqlName: SqlName;
  /** The Postgres schema the table lives in, if not the default one. */
  readonly namespace?: string | undefined;
  readonly columns: Cols;
  /**
   * Set for sources that are not tables, e.g. `Json.elements(...)`: the SQL
   * that goes in FROM / JOIN, alias included.
   */
  readonly source?: Node | undefined;
  /**
   * For a subquery source: its query, for `WITH name AS (query)` when the
   * source is a common table expression (`db.with(source)`).
   */
  readonly cte?: { readonly body: Node; readonly recursive: boolean } | undefined;
  /** Table-level constraints, built on first use (see `Constraint`). */
  readonly constraints?: (() => ReadonlyArray<AnyConstraint>) | undefined;
  /** Schema objects the table needs beyond its columns' (see `requires`). */
  readonly dependsOn?: ReadonlyArray<object> | undefined;
  /**
   * Options of the table's dialect, kept in its snapshot as they are (plain
   * JSON) for the dialect's migrator: Postgres's `partitionBy`, say.
   */
  readonly options?: Readonly<Record<string, unknown>> | undefined;
}

export type Table<Name extends string, Cols, SqlName extends string = Name> = Cols & {
  readonly [TableTypeId]: TableMeta<Name, Cols, SqlName>;
};

export interface AnyTable {
  readonly [TableTypeId]: TableMeta<string, Record<string, AnyColumn>, string>;
}

/** The real table name, which an alias shares with its table. */
export type SqlName<T extends AnyTable> = T[TableTypeId]["sqlName"];

export type Name<T extends AnyTable> = T[TableTypeId]["name"];
export type Columns<T extends AnyTable> = T[TableTypeId]["columns"];

export const DialectTypeId: unique symbol = Symbol.for("effect-orm/Table/Dialect");
export type DialectTypeId = typeof DialectTypeId;

/**
 * The dialects a table is of: those of its columns' types (see
 * `Dialect.Of`), or for a subquery under an alias, those of its query.
 */
export type Dialects<T extends AnyTable> =
  | Dialect.DialectsOf<Columns<T>[keyof Columns<T>]["codec"]>
  | (T extends { readonly [DialectTypeId]: (_: never) => infer D extends string } ? D : never);

/** A table type, declared to be of dialect `D` (see `Dialects`). */
export type OfDialect<T, D extends string> = T & { readonly [DialectTypeId]: (_: never) => D };

/** The dialect stamp of `T`, if it has one, for a table derived from it. */
type DialectOf<T> = T extends { readonly [DialectTypeId]: infer F }
  ? { readonly [DialectTypeId]: F }
  : {};

/**
 * What a clause over this table alone accepts: its name, and the markers of
 * the dialect-only syntax its dialect has (see `Dialect.Allowed`).
 */
export type Scope<T extends AnyTable> = Name<T> | Dialect.Allowed<Dialects<T>>;

export const meta = <T extends AnyTable>(table: T): T[TableTypeId] => table[TableTypeId];

/**
 * The columns of a table, alias or view, keyed by property name (Drizzle's
 * `getColumns`). Each is a typed `Column`, usable in any clause.
 */
export const getColumns = <T extends AnyTable>(table: T): Columns<T> => meta(table).columns;

/** The table's real name in the database, the same for an alias (Drizzle's `getTableName`). */
export const getName = <T extends AnyTable>(table: T): SqlName<T> => meta(table).sqlName;
export const isTable = (u: unknown): u is AnyTable =>
  typeof u === "object" && u !== null && TableTypeId in u;

export type BindColumns<TName extends string, B> = {
  readonly [K in keyof B]: B[K] extends ColumnBuilder<
    infer S,
    infer NN,
    infer HD,
    infer PK,
    infer G,
    infer Ref
  >
    ? Column<TName, S, NN, HD, PK, G, Ref, B>
    : never;
};

type RebindColumns<TName extends string, Cols> = {
  readonly [K in keyof Cols]: Cols[K] extends Column<
    any,
    infer S,
    infer NN,
    infer HD,
    infer PK,
    infer G,
    infer Ref,
    infer Def
  >
    ? Column<TName, S, NN, HD, PK, G, Ref, Def>
    : never;
};

/**
 * The table a column belongs to, from the column's type alone: what
 * `Relation` uses to type the rows on the other side of a foreign key.
 * `never` for columns that are not a table's (e.g. of a `Json.elements` source).
 */
export type Of<C> =
  C extends Column<infer N, any, any, any, any, any, any, infer Def>
    ? unknown extends Def
      ? never
      : Table<N, BindColumns<N, Def>>
    : never;

const tables = new WeakMap<object, AnyTable>();

/** The table (or alias) a column was declared on, if any. */
export const ofColumn = (column: object): AnyTable | undefined => tables.get(column);

const phantom = {} as Expr<any, any>[ExprTypeId];

const bindColumn = (
  table: string,
  namespace: string | undefined,
  key: string,
  schema: AnyCodec,
  config: ColumnConfig,
): AnyColumn => {
  const name = config.name ?? key;
  const node: Node = { _tag: "Column", table, name };
  return {
    [ExprTypeId]: phantom,
    _tag: "Column",
    node,
    selectNode: config.readAs ? raw("CAST(", node, ` AS ${config.readAs})`) : undefined,
    propagatesNull: true,
    key,
    name,
    table,
    namespace,
    codec: schema,
    schema: config.notNull ? schema : Schema.NullOr(schema),
    config,
  } as unknown as AnyColumn;
};

const build = (
  name: string,
  sqlName: string,
  defs: Record<string, { schema: AnyCodec; config: ColumnConfig }>,
  constraintsOf?: (table: any) => ReadonlyArray<AnyConstraint>,
  namespace?: string,
) => {
  const columns: Record<string, AnyColumn> = {};
  for (const [key, def] of Object.entries(defs))
    columns[key] = bindColumn(name, namespace, key, def.schema, def.config);
  let built: ReadonlyArray<AnyConstraint> | undefined;
  const table: Record<string | symbol, unknown> = {
    ...columns,
    [TableTypeId]: {
      name,
      sqlName,
      ...(namespace !== undefined ? { namespace } : {}),
      columns,
      ...(constraintsOf ? { constraints: () => (built ??= constraintsOf(table)) } : {}),
    },
  };
  for (const c of Object.values(columns)) tables.set(c, table as unknown as AnyTable);
  return table;
};

/**
 * Declare a table. The optional third argument returns its table-level
 * constraints (see `Constraint`); it runs on first use, so it may refer to
 * tables declared later:
 *
 *     const follows = Table.make("follows", {
 *       followerId: Column.integer().named("follower_id"),
 *       followeeId: Column.integer().named("followee_id"),
 *     }, (t) => [Constraint.primaryKey({ columns: [t.followerId, t.followeeId] })])
 */
/** The dialect-only markers a table of these column builders accepts in its constraints. */
type BuildersAllowed<B extends Record<string, AnyColumnBuilder>> = Dialect.Allowed<
  Dialect.DialectsOf<B[keyof B]["schema"]>
>;

export const make = <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: TName,
  columns: B,
  constraints?: (
    table: Table<TName, BindColumns<TName, B>>,
  ) => ReadonlyArray<Constraint<NoInfer<TName> | BuildersAllowed<B>>>,
): Table<TName, BindColumns<TName, B>> => build(name, name, columns, constraints) as any;

/**
 * `make`, for a table in a namespace (a Postgres schema). Dialect packages
 * wrap it: `PgSchema.make("core").table(...)`.
 */
export const makeIn =
  (namespace: string) =>
  <const TName extends string, const B extends Record<string, AnyColumnBuilder>>(
    name: TName,
    columns: B,
    constraints?: (
      table: Table<TName, BindColumns<TName, B>>,
    ) => ReadonlyArray<Constraint<NoInfer<TName> | BuildersAllowed<B>>>,
  ): Table<TName, BindColumns<TName, B>> =>
    build(name, name, columns, constraints, namespace) as any;

// ---------------------------------------------------------------------------
// Tables from Effect Schemas
// ---------------------------------------------------------------------------

/** A column builder that keeps a field's type: what an override must be. */
export type FieldBuilder<S> = ColumnBuilder<
  Schema.Codec<NonNullable<TypeOf<S>>, any, never, never>,
  null extends TypeOf<S> ? boolean : true,
  boolean,
  boolean,
  boolean,
  unknown
>;

type TypeOf<S> = S extends { readonly Type: infer T } ? T : never;

type FieldColumn<S, D extends Target> = S extends AnyCodec
  ? ColumnFromSchema<S, D>
  : Unsupported<D, S extends Schema.Top ? S["Encoded"] : unknown>;

/**
 * How `fromSchema` makes one field's column instead: a builder of the same
 * type (`Column.timestamp()`), or a function of the column it would make
 * (`(c) => c.primaryKey()`).
 */
export type FieldOverride<S, D extends Target = "portable"> =
  | FieldBuilder<S>
  | ((column: FieldColumn<S, D>) => FieldBuilder<S>);

/** The fields `fromSchema` can't make a column of in `D`: each needs an override. */
export type UnsupportedFields<F extends Schema.Struct.Fields, D extends Target> = {
  [K in keyof F]: FieldColumn<F[K], D> extends Unsupported<any, any> ? K : never;
}[keyof F];

/** Overrides for some fields, by key. */
export type FieldOverrides<F extends Schema.Struct.Fields, D extends Target = "portable"> = {
  readonly [K in keyof F]?: FieldOverride<F[K], D>;
};

/** The column builders `fromSchema` makes of `F` with overrides `O`. */
export type FieldBuilders<F extends Schema.Struct.Fields, O, D extends Target> = {
  readonly [K in keyof F]: K extends keyof O
    ? Exclude<O[K], undefined> extends (column: any) => infer R
      ? R
      : Exclude<O[K], undefined>
    : FieldColumn<F[K], D>;
};

type SchemaTable<TName extends string, B, D extends Target> = D extends Dialect.Name
  ? OfDialect<Table<TName, BindColumns<TName, B>>, D>
  : Table<TName, BindColumns<TName, B>>;

type AnyBuilders<B> = { [K in keyof B]: Extract<B[K], AnyColumnBuilder> };

type SchemaConstraints<TName extends string, B, D extends Target> = (
  table: SchemaTable<TName, B, D>,
) => ReadonlyArray<
  Constraint<NoInfer<TName> | BuildersAllowed<AnyBuilders<B>> | DialectAllowed<D>>
>;

/**
 * The columns a constraints callback sees: the inferred ones, whatever the
 * overrides (the callback is typed before them), with the field's type for
 * a field that needs one.
 */
type ConstraintBuilders<F extends Schema.Struct.Fields, D extends Target> = {
  readonly [K in keyof F]: FieldColumn<F[K], D> extends Unsupported<any, any>
    ? FieldBuilder<F[K]>
    : FieldColumn<F[K], D>;
};

type DialectAllowed<D extends Target> = D extends Dialect.Name ? Dialect.Allowed<D> : never;

/** Overrides `fromSchema` must have: one for each field it can't make a column of. */
export type RequiredOverrides<F extends Schema.Struct.Fields, D extends Target> = {
  readonly [K in UnsupportedFields<F, D>]-?: FieldOverride<F[K], D>;
};

/** What `fromSchema` says of a schema with unsupported fields and no overrides. */
export interface NeedsOverrides<Keys> {
  readonly "fromSchema: these fields need an override": Keys;
}

/** `fromSchema`'s signature, for a target (portable, or a dialect). */
export interface FromSchemaFn<D extends Target> {
  <
    const TName extends string,
    const F extends Schema.Struct.Fields,
    const O extends FieldOverrides<F, D>,
  >(
    name: TName,
    schema: { readonly fields: F },
    // A conditional rest keeps the override callbacks' parameters typed: an
    // intersection in the parameter's own type loses them.
    ...args: [UnsupportedFields<F, D>] extends [never]
      ? [overrides: O, constraints?: SchemaConstraints<TName, ConstraintBuilders<F, D>, D>]
      : [
          overrides: O & RequiredOverrides<F, D>,
          constraints?: SchemaConstraints<TName, ConstraintBuilders<F, D>, D>,
        ]
  ): SchemaTable<TName, FieldBuilders<F, O, D>, D>;
  <const TName extends string, const F extends Schema.Struct.Fields>(
    name: TName,
    schema: { readonly fields: F },
    ...needs: [UnsupportedFields<F, D>] extends [never]
      ? []
      : [overrides: NeedsOverrides<UnsupportedFields<F, D>>]
  ): SchemaTable<TName, FieldBuilders<F, {}, D>, D>;
}

/** `fromSchema` for a target, trying `rule` first: for dialect packages. */
export const fromSchemaWith = <D extends Target>(target: D, rule?: SchemaRule): FromSchemaFn<D> =>
  ((name: string, schema: { readonly fields: Schema.Struct.Fields }, ...args: Array<any>) => {
    const [overrides, constraints] = args as [
      Record<string, unknown> | undefined,
      ((table: any) => ReadonlyArray<AnyConstraint>) | undefined,
    ];
    const builders: Record<string, AnyColumnBuilder> = {};
    for (const [key, field] of Object.entries(schema.fields)) {
      const override = overrides?.[key];
      if (override !== undefined && typeof override !== "function") {
        builders[key] = override as AnyColumnBuilder;
        continue;
      }
      const column = columnFromSchemaWith(field as AnyCodec, rule, target, key);
      builders[key] =
        typeof override === "function"
          ? (override as (c: AnyColumnBuilder) => AnyColumnBuilder)(column)
          : column;
    }
    return build(name, name, builders, constraints) as any;
  }) as FromSchemaFn<D>;

/**
 * A table from an Effect Schema: a `Schema.Struct`, a `Schema.Class` or
 * anything with `fields`. Each field becomes a column (see
 * `Column.fromSchema`), keyed and named by its property; overrides refine
 * or replace some, and must keep the field's type:
 *
 *     class User extends Schema.Class<User>("User")({
 *       id: Schema.Int,
 *       email: Schema.String.check(Schema.isMaxLength(320)),
 *       bio: Schema.NullOr(Schema.String),
 *     }) {}
 *
 *     const users = Table.fromSchema("users", User, {
 *       id: (c) => c.primaryKey().autoIncrement(),
 *       email: (c) => c.unique().named("email_address"),
 *     })
 *
 * A field with no portable column (an array, a `Date`, an optional key) is a
 * type error until it has an override; `Pg.Table.fromSchema` and
 * `Sqlite.Table.fromSchema` store more. Constraints come last, as in `make`.
 */
export const fromSchema: FromSchemaFn<"portable"> = fromSchemaWith("portable");

/**
 * What a table needs from its database (e.g. `"postgis"`): what its
 * columns' types need, plus anything added with `requires`. `Database.make`
 * checks that the database provides all of it.
 */
export type Requirements<T extends AnyTable> =
  | Requirement.Of<Columns<T>[keyof Columns<T>]["codec"]>
  | Requirement.Of<T>;

/**
 * Declare that a table needs objects its column types don't show, such as
 * an extension whose function a default, a check or a trigger calls. The
 * table then depends on them (the migrator creates them first), and
 * `Database.make` checks that the database declares them:
 *
 *     const users = Table.requires(
 *       Table.make("users", { id: Column.uuid().defaultSql("uuid_generate_v4()") }),
 *       Extensions.uuidOssp,
 *     )
 */
export const requires = <T extends AnyTable, const P extends ReadonlyArray<object>>(
  table: T,
  ...objects: P
): Requirement.With<T, Requirement.ProvidedBy<P[number]>> => {
  const m = meta(table);
  return {
    ...table,
    [TableTypeId]: { ...m, dependsOn: [...(m.dependsOn ?? []), ...objects] },
  } as any;
};

/**
 * The table's identity in its database: `core.node` for a table in a
 * namespace, its SQL name otherwise. Routing and migrations key on it.
 */
export const qualifiedName = (table: AnyTable): string => {
  const m = meta(table);
  return m.namespace === undefined ? m.sqlName : `${m.namespace}.${m.sqlName}`;
};

/**
 * Re-bind a table under another name, for self joins:
 *
 *     const author = Table.alias(users, "author")
 *     // FROM "users" AS "author"; author.id is Expr<number, "author">
 */
export const alias = <T extends AnyTable, const A extends string>(
  table: T,
  alias: A,
): Table<A, RebindColumns<A, Columns<T>>, SqlName<T>> & DialectOf<T> => {
  const m = meta(table);
  const defs: Record<string, { schema: AnyCodec; config: ColumnConfig }> = {};
  for (const [key, col] of Object.entries(m.columns))
    defs[key] = { schema: col.codec, config: col.config };
  return build(alias, m.sqlName, defs, undefined, m.namespace) as any;
};

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

type IsOptionalOnInsert<C> =
  C extends Column<any, any, infer NN, infer HD, any, any, any, any>
    ? NN extends true
      ? HD
      : true
    : never;

/** Generated columns: the database computes them, so they are never written. */
type GeneratedKeys<Cols> = {
  [K in keyof Cols]: Cols[K] extends { readonly _Generated: true } ? K : never;
}[keyof Cols];
type WritableKeys<Cols> = Exclude<keyof Cols, GeneratedKeys<Cols>>;

type OptionalInsertKeys<Cols> = {
  [K in WritableKeys<Cols>]: IsOptionalOnInsert<Cols[K]> extends true ? K : never;
}[WritableKeys<Cols>];
type RequiredInsertKeys<Cols> = Exclude<WritableKeys<Cols>, OptionalInsertKeys<Cols>>;

/** A decoded row. */
export type Select<T extends AnyTable> = Simplify<{
  readonly [K in keyof Columns<T>]: ExprType<Columns<T>[K]>;
}>;

/** What `insert(table).values(...)` accepts: defaulted and nullable columns are optional. */
export type Insert<T extends AnyTable> = Simplify<
  { readonly [K in RequiredInsertKeys<Columns<T>>]: ExprType<Columns<T>[K]> } & {
    readonly [K in OptionalInsertKeys<Columns<T>>]?: ExprType<Columns<T>[K]>;
  }
>;

/** What `update(table).set(...)` accepts: a value, or an expression over the same table. */
export type Update<T extends AnyTable> = {
  readonly [K in WritableKeys<Columns<T>>]?:
    | ExprType<Columns<T>[K]>
    | Expr<ExprType<Columns<T>[K]>, Scope<T>>;
};

// ---------------------------------------------------------------------------
// Derived Effect Schemas (the drizzle-zod idea, but native)
// ---------------------------------------------------------------------------

type SelectFields<Cols> = {
  readonly [K in keyof Cols]: Cols[K] extends { readonly schema: infer S extends AnyCodec }
    ? S
    : never;
};
type InsertFields<Cols> = {
  readonly [K in WritableKeys<Cols>]: Cols[K] extends { readonly schema: infer S extends AnyCodec }
    ? IsOptionalOnInsert<Cols[K]> extends true
      ? Schema.optionalKey<S>
      : S
    : never;
};
type UpdateFields<Cols> = {
  readonly [K in WritableKeys<Cols>]: Cols[K] extends { readonly schema: infer S extends AnyCodec }
    ? Schema.optionalKey<S>
    : never;
};

const mapColumns = (
  table: AnyTable,
  f: (c: AnyColumn) => Schema.Top,
  writableOnly = false,
): Record<string, Schema.Top> => {
  const out: Record<string, Schema.Top> = {};
  for (const [k, c] of Object.entries(meta(table).columns)) {
    if (writableOnly && c.config.generated) continue;
    out[k] = f(c);
  }
  return out;
};

const isOptionalOnInsert = (c: AnyColumn) =>
  !c.config.notNull ||
  c.config.autoIncrement ||
  c.config.defaultValue !== undefined ||
  c.config.defaultSql !== undefined ||
  c.config.defaultFn !== undefined;

/** The decoded row as a Schema. Its `Encoded` side is the driver row. */
export const selectSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<SelectFields<Columns<T>>> =>
  Schema.Struct(mapColumns(table, (c) => c.schema)) as any;

/** The insert payload as a Schema, e.g. to validate an HTTP request body. */
export const insertSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<InsertFields<Columns<T>>> =>
  Schema.Struct(
    mapColumns(
      table,
      (c) => (isOptionalOnInsert(c) ? Schema.optionalKey(c.schema) : c.schema),
      true,
    ),
  ) as any;

/** A partial update payload as a Schema. */
export const updateSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<UpdateFields<Columns<T>>> =>
  Schema.Struct(mapColumns(table, (c) => Schema.optionalKey(c.schema), true)) as any;

/** A column's value as JSON: its decoded type, encoded the way `Schema.toCodecJson` does. */
type JsonOf<S extends Schema.Top> = Schema.toCodecJson<Schema.toType<S>>;

const jsonOf = (schema: Schema.Top): Schema.Top => Schema.toCodecJson(Schema.toType(schema));

type JsonFields<Cols> = {
  readonly [K in keyof Cols]: Cols[K] extends { readonly schema: infer S extends AnyCodec }
    ? JsonOf<S>
    : never;
};

/**
 * The decoded row as JSON, e.g. for an HTTP response: the same type as
 * `selectSchema`, but encoded to JSON (`DateTime` to ISO text, `bigint` to
 * a string, ...) instead of to the driver's row.
 */
export const jsonSchema = <T extends AnyTable>(table: T): Schema.Struct<JsonFields<Columns<T>>> =>
  Schema.Struct(mapColumns(table, (c) => jsonOf(c.schema))) as any;

type ModelField<C> = C extends { readonly schema: infer S extends AnyCodec }
  ? C extends { readonly _Generated: true }
    ? VariantSchema.Field<{ readonly select: S; readonly json: JsonOf<S> }>
    : VariantSchema.Field<{
        readonly select: S;
        readonly insert: IsOptionalOnInsert<C> extends true ? Schema.optionalKey<S> : S;
        readonly update: S;
        readonly json: JsonOf<S>;
        readonly jsonCreate: IsOptionalOnInsert<C> extends true
          ? Schema.optionalKey<JsonOf<S>>
          : JsonOf<S>;
        readonly jsonUpdate: JsonOf<S>;
      }>
  : never;

/** The fields of an `effect/schema` `Model` for a table's rows (see `modelFields`). */
export type ModelFields<T extends AnyTable> = {
  readonly [K in keyof Columns<T>]: ModelField<Columns<T>[K]>;
};

/**
 * A table's columns as the fields of an `effect/schema` `Model`, for code
 * built on `Model.Class` and `SqlModel` (`makeRepository`,
 * `makeDataLoaders`):
 *
 *     class User extends Model.Class<User>("User")(Table.modelFields(users)) {}
 *     const repo = yield* SqlModel.makeRepository(User, { tableName: "users", spanPrefix: "User", idColumn: "id" })
 *
 * Each column gives every variant: `select` and `update` decode the driver's
 * row like `selectSchema`; `insert` leaves out nothing but makes defaulted,
 * nullable and auto-increment columns optional, like `insertSchema`; `json`,
 * `jsonCreate` and `jsonUpdate` are the same values encoded to JSON, like
 * `jsonSchema`. Generated (computed) columns are only in `select` and `json`.
 * Spread the fields to add or override some: `{ ...Table.modelFields(users),
 * password: Model.Sensitive(Schema.String) }`.
 */
export const modelFields = <T extends AnyTable>(table: T): ModelFields<T> => {
  const out: Record<string, unknown> = {};
  for (const [k, c] of Object.entries(meta(table).columns)) {
    const json = jsonOf(c.schema);
    out[k] = c.config.generated
      ? Model.Field({ select: c.schema, json })
      : Model.Field({
          select: c.schema,
          insert: isOptionalOnInsert(c) ? Schema.optionalKey(c.schema) : c.schema,
          update: c.schema,
          json,
          jsonCreate: isOptionalOnInsert(c) ? Schema.optionalKey(json) : json,
          jsonUpdate: json,
        });
  }
  return out as ModelFields<T>;
};

/** @internal */
export const columnIsOptionalOnInsert = isOptionalOnInsert;

/** The table-level constraints declared with `make`'s third argument. */
export const constraints = (table: AnyTable): ReadonlyArray<AnyConstraint> =>
  meta(table).constraints?.() ?? [];

/**
 * The primary key's columns, in key order: those of a table-level
 * `Constraint.primaryKey`, or the column marked `.primaryKey()`. Empty when
 * the table has no primary key.
 */
export const primaryKeyColumns = (table: AnyTable): ReadonlyArray<AnyColumn> => {
  const m = meta(table);
  const all = Object.values(m.columns);
  const pk = constraints(table).find((c) => c._tag === "PrimaryKey");
  if (pk) return pk.columns.map((k) => all.find((c) => c.name === k.name)!);
  return all.filter((c) => c.config.primaryKey);
};

/** A unique constraint, declared on a column (`.unique()`) or the table. */
export interface UniqueConfig {
  readonly name: string | undefined;
  readonly columns: ReadonlyArray<AnyColumn>;
  readonly nullsNotDistinct: boolean;
}

/** A foreign key, declared on a column (`.references(...)`) or the table. */
export interface ForeignKeyConfig {
  readonly name: string | undefined;
  readonly columns: ReadonlyArray<AnyColumn>;
  /** The referenced columns, in key order. */
  readonly foreignColumns: ReadonlyArray<KeyColumn>;
  readonly onDelete: ReferentialAction | undefined;
  readonly onUpdate: ReferentialAction | undefined;
}

/**
 * What a table declares, for code that builds queries from table metadata
 * (sorting, filtering, JSON:API resources). The analogue of Drizzle's
 * `getTableConfig`: column-level and table-level constraints side by side.
 */
export interface TableConfig<T extends AnyTable> {
  /** The name columns are qualified with: the table name, or its alias. */
  readonly name: Name<T>;
  /** The table's real name in the database. */
  readonly sqlName: SqlName<T>;
  readonly columns: Columns<T>;
  /** The primary key's columns, in key order. Empty when there is none. */
  readonly primaryKey: ReadonlyArray<AnyColumn>;
  readonly uniques: ReadonlyArray<UniqueConfig>;
  readonly foreignKeys: ReadonlyArray<ForeignKeyConfig>;
  readonly checks: ReadonlyArray<Check>;
}

export const getConfig = <T extends AnyTable>(table: T): TableConfig<T> => {
  const m = meta(table);
  const all = Object.values(m.columns);
  const own = (keys: ReadonlyArray<KeyColumn>) =>
    keys.map((k) => all.find((c) => c.name === k.name)!);
  const declared = constraints(table);
  return {
    name: m.name,
    sqlName: m.sqlName,
    columns: m.columns as Columns<T>,
    primaryKey: primaryKeyColumns(table),
    uniques: [
      ...all
        .filter((c) => c.config.unique)
        .map((c) => ({ name: undefined, columns: [c], nullsNotDistinct: false })),
      ...declared.flatMap((c) =>
        c._tag === "Unique"
          ? [
              {
                name: c.name,
                columns: own(c.columns),
                nullsNotDistinct: c.nulls === "not distinct",
              },
            ]
          : [],
      ),
    ],
    foreignKeys: [
      ...all.flatMap((c) => {
        if (!c.config.references) return [];
        const options = c.config.referenceOptions;
        return [
          {
            name: options?.name,
            columns: [c],
            foreignColumns: [c.config.references() as KeyColumn],
            onDelete: options?.onDelete,
            onUpdate: options?.onUpdate,
          },
        ];
      }),
      ...declared.flatMap((c) =>
        c._tag === "ForeignKey"
          ? [
              {
                name: c.name,
                columns: own(c.columns),
                foreignColumns: c.foreignColumns,
                onDelete: c.onDelete,
                onUpdate: c.onUpdate,
              },
            ]
          : [],
      ),
    ],
    checks: declared.filter((c): c is Check => c._tag === "Check"),
  };
};

/**
 * A column by its key in the table definition or its SQL name, for code that
 * only knows names at run time. See `Database.table`.
 */
export const column = <T extends AnyTable>(table: T, name: string): Option.Option<AnyColumn> => {
  const columns = meta(table).columns as Record<string, AnyColumn>;
  const byKey = Object.hasOwn(columns, name) ? columns[name] : undefined;
  return Option.fromUndefinedOr(byKey ?? Object.values(columns).find((c) => c.name === name));
};

/** The primary key column, if the key is a single column. */
export const primaryKey = (table: AnyTable): AnyColumn | undefined => {
  const pks = primaryKeyColumns(table);
  return pks.length === 1 ? pks[0] : undefined;
};

/** The columns of a relation derived from a query (a view or a subquery), typed by its row. */
export type DerivedColumns<Name extends string, Row> = {
  readonly [K in keyof Row]: Column<Name, Schema.Codec<Row[K], any, never, never>, true, false>;
};

const derivedConfig = (name: string): ColumnConfig => ({
  sqlType: "",
  name,
  notNull: true,
  primaryKey: false,
  autoIncrement: false,
  unique: false,
  defaultValue: undefined,
  defaultSql: undefined,
  defaultFn: undefined,
  references: undefined,
  dependsOn: [],
});

/**
 * @internal A table-like value over the result of a query: a view (`sqlName`
 * is its name) or a subquery in FROM (`source` is its SQL, `sqlName` empty).
 */
export const unsafeMakeDerived = (
  name: string,
  columns: Record<string, AnyCodec>,
  options: {
    readonly sqlName: string;
    readonly source?: Node;
    readonly cte?: { readonly body: Node; readonly recursive: boolean };
    readonly namespace?: string | undefined;
  } = { sqlName: name },
): AnyTable => {
  const defs: Record<string, { schema: AnyCodec; config: ColumnConfig }> = {};
  for (const [key, schema] of Object.entries(columns))
    defs[key] = { schema, config: derivedConfig(key) };
  const table = build(name, options.sqlName, defs, undefined, options.namespace);
  return {
    ...table,
    [TableTypeId]: { ...(table[TableTypeId] as object), source: options.source, cte: options.cte },
  } as unknown as AnyTable;
};
