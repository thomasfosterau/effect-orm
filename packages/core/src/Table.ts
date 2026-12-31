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
 *     Table.Select<typeof users> // { readonly id: number; readonly name: string; readonly bio: Option<string> }
 *     Table.selectSchema(users)  // the same row, as an Effect Schema
 */
import type { SqlNullable } from "./internal/wire.ts";
import { jsonText } from "./internal/json.ts";
import type { MutableFields, UnknownFields } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { definedKeys } from "./internal/defined.ts";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as Model from "effect/schema/Model";
import * as VariantSchema from "effect/schema/VariantSchema";
import {
  annotation,
  type AnyColumnBuilder,
  type ColumnAnnotation,
  type ColumnBuilder,
  type ColumnConfig,
  type FromSchema as ColumnFromSchema,
  fromSchemaWith as columnFromSchemaWith,
  type ReferentialAction,
  type SchemaRule,
  snakeCase,
  type TableAnnotation,
  type Target,
  type Unsupported,
} from "./Column.ts";
import type { AnyConstraint, Check, Constraint, KeyColumn } from "./Constraint.ts";
import {
  type AnyCodec,
  type Expr,
  ExprTypeId,
  type ExprType,
  type IsNullable,
  isNullable,
  type Node,
  type NonNull,
  nonNull,
  nullable,
  raw,
} from "./Expr.ts";
import { TableTypeId } from "./internal/table-ref.ts";
import type * as Dialect from "./Dialect.ts";
import type * as Requirement from "./Requirement.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";

export { TableTypeId } from "./internal/table-ref.ts";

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
> extends Expr<NotNull extends true ? S["Type"] : Option.Option<S["Type"]>, TName> {
  readonly _tag: "Column";
  /** The property key in the table definition. */
  readonly key: string;
  /** The column name in the database. */
  readonly name: string;
  /** The table name, or alias, this column is bound to. */
  readonly table: TName;
  /** The Postgres schema of the column's table, if not the default one. */
  readonly namespace?: string;
  /** The column's codec, without nullability. */
  readonly codec: S;
  readonly schema: NotNull extends true
    ? S
    : Schema.Codec<Option.Option<S["Type"]>, SqlNullable<S["Encoded"]>, never, never>;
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

/** The decoded type of a column: an `Option` for nullable columns. */
export type ColumnType<C> = C extends Expr<infer T, any> ? T : never;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export interface TableMeta<TName extends string, Cols, TSqlName extends string = TName> {
  /** The name used to qualify columns: the table name, or its alias. */
  readonly name: TName;
  /** The table's real name in the database (the same for an alias). */
  readonly sqlName: TSqlName;
  /** The Postgres schema the table lives in, if not the default one. */
  readonly namespace?: string;
  readonly columns: Cols;
  /**
   * Set for sources that are not tables, e.g. `Json.elements(...)`: the SQL
   * that goes in FROM / JOIN, alias included.
   */
  readonly source?: Node;
  /**
   * For a subquery source: its query, for `WITH name AS (query)` when the
   * source is a common table expression (`db.with(source)`).
   */
  readonly cte?: {
    readonly body: Node;
    readonly recursive: boolean;
    /** `AS MATERIALIZED` (true) or `AS NOT MATERIALIZED` (false); unset lets the planner choose. */
    readonly materialized?: boolean;
    /** For a data-modifying CTE, the table it writes (qualified name). */
    readonly writes?: string;
    /** Clauses after the body: Postgres's `SEARCH ...` and `CYCLE ...`. */
    readonly clauses?: Node;
  };
  /**
   * For a subquery source: the tables and views its query reads (qualified
   * names), so a client routes a query over it to the database that has them.
   */
  readonly reads?: ReadonlyArray<string>;
  /** Table-level constraints, built on first use (see `Constraint`). */
  readonly constraints?: () => ReadonlyArray<AnyConstraint>;
  /** Schema objects the table needs beyond its columns' (see `requires`). */
  readonly dependsOn?: ReadonlyArray<object>;
  /**
   * Options of the table's dialect, kept in its snapshot as they are (plain
   * JSON) for the dialect's migrator: Postgres's `partitionBy`, say.
   */
  readonly options?: UnknownFields;
  /** The table's comment (see `comment`). */
  readonly comment?: string;
}

export type Table<TName extends string, Cols, TSqlName extends string = TName> = Cols & {
  readonly [TableTypeId]: TableMeta<TName, Cols, TSqlName>;
};

export interface AnyTable {
  readonly [TableTypeId]: TableMeta<string, globalThis.Record<string, AnyColumn>, string>;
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
export { isTable } from "./internal/table-ref.ts";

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

const tables = new WeakMap<WeakKey, AnyTable>();

/** The table (or alias) a column was declared on, if any. */
export const ofColumn = (column: WeakKey): Option.Option<AnyTable> =>
  Option.fromUndefinedOr(tables.get(column));

// SAFETY: the brand is a phantom type: nothing reads it at run time.
const phantom = {} as Expr<any, any>[ExprTypeId];

const bindColumn = (
  table: string,
  schemaName: Option.Option<string>,
  key: string,
  schema: AnyCodec,
  config: ColumnConfig,
): AnyColumn => {
  const name = config.name ?? key;
  const node: Node = { _tag: "Column", table, name };
  // SAFETY: every member of `AnyColumn` is set here, and its expression brand is the phantom above.
  return {
    [ExprTypeId]: phantom,
    _tag: "Column",
    node,
    selectNode: config.readAs ? raw("CAST(", node, ` AS ${config.readAs})`) : undefined,
    propagatesNull: true,
    key,
    name,
    table,
    ...Option.match(schemaName, { onNone: () => ({}), onSome: (namespace) => ({ namespace }) }),
    codec: schema,
    schema: config.notNull ? schema : nullable(schema),
    config,
  } as AnyColumn;
};

const build = (
  name: string,
  sqlName: string,
  defs: globalThis.Record<string, { schema: AnyCodec; config: ColumnConfig }>,
  constraintsOf?: (table: any) => ReadonlyArray<AnyConstraint>,
  namespace?: string,
) => {
  const columns: globalThis.Record<string, AnyColumn> = {};
  Array.forEach(Record.toEntries(defs), ([key, def]) => {
    columns[key] = bindColumn(name, Option.fromUndefinedOr(namespace), key, def.schema, def.config);
  });
  let built = Option.none<ReadonlyArray<AnyConstraint>>();
  const table = {
    ...columns,
    [TableTypeId]: {
      name,
      sqlName,
      ...definedKeys({ namespace }),
      columns,
      ...definedKeys({
        constraints: constraintsOf
          ? (): ReadonlyArray<AnyConstraint> =>
              Option.getOrElse(built, () => {
                const made = constraintsOf(table);
                built = Option.some(made);
                return made;
              })
          : undefined,
      }),
    },
  };
  Array.forEach(Record.values(columns), (value) => {
    tables.set(value, table);
  });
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
type BuildersAllowed<B extends globalThis.Record<string, AnyColumnBuilder>> = Dialect.Allowed<
  Dialect.DialectsOf<B[keyof B]["schema"]>
>;

// SAFETY: `build` makes the table from `columns` at run time; its precise type is `make`'s declared
// result.
export const make = <
  const TName extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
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
  <const TName extends string, const B extends globalThis.Record<string, AnyColumnBuilder>>(
    name: TName,
    columns: B,
    constraints?: (
      table: Table<TName, BindColumns<TName, B>>,
    ) => ReadonlyArray<Constraint<NoInfer<TName> | BuildersAllowed<B>>>,
  ): Table<TName, BindColumns<TName, B>> =>
    // SAFETY: `build` makes the table from `columns` at run time; its precise type is the declared
    // result.
    build(name, name, columns, constraints, namespace) as any;

// ---------------------------------------------------------------------------
// Tables from Effect Schemas
// ---------------------------------------------------------------------------

/** A column builder that keeps a field's type: what an override must be. */
export type FieldBuilder<S> = ColumnBuilder<
  Schema.Codec<NonNull<TypeOf<S>>, any, never, never>,
  IsNullable<TypeOf<S>> extends true ? boolean : true,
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
 * What a model says of its fields beyond their types (see `fromModel`):
 * `app`, the keys the application fills on insert (a constructor default,
 * like `Model.DateTimeInsert`); `db`, the keys the database generates
 * (`Model.GeneratedByDb`). Plain schemas have neither.
 */
export interface FieldDefaults {
  readonly app: PropertyKey;
  readonly db: PropertyKey;
}

/** A plain schema's: no defaults. */
export interface NoDefaults extends FieldDefaults {
  readonly app: never;
  readonly db: never;
}

type WithDefault<B> =
  B extends ColumnBuilder<infer S, infer NN, any, infer PK, infer G, infer R>
    ? ColumnBuilder<S, NN, true, PK, G, R>
    : B;

/** The column `fromSchema` makes of field `K`, before overrides. */
type FieldKeyColumn<
  F,
  K extends keyof F,
  D extends Target,
  M extends FieldDefaults,
> = K extends M["app"] ? WithDefault<FieldColumn<F[K], D>> : FieldColumn<F[K], D>;

/** A column the database fills: one with a default, or a generated one. */
export type GeneratedBuilder<S> = FieldBuilder<S> &
  ({ readonly _HasDefault: true } | { readonly _Generated: true });

type KeyBuilder<F, K extends keyof F, M extends FieldDefaults> = K extends M["db"]
  ? GeneratedBuilder<F[K]>
  : FieldBuilder<F[K]>;

/**
 * How `fromSchema` makes one field's column instead: a builder of the same
 * type (`Column.timestamp()`), or a function of the column it would make
 * (`(c) => c.primaryKey()`). For a field the database generates
 * (`Model.GeneratedByDb`), the column must say how: a default, an
 * auto-increment or a generated column.
 */
export type FieldOverride<
  F,
  K extends keyof F,
  D extends Target = "portable",
  M extends FieldDefaults = NoDefaults,
> = KeyBuilder<F, K, M> | ((column: FieldKeyColumn<F, K, D, M>) => KeyBuilder<F, K, M>);

/** The fields `fromSchema` can't make a column of in `D`: each needs an override. */
export type UnsupportedFields<F extends Schema.Struct.Fields, D extends Target> = {
  [K in keyof F]: FieldColumn<F[K], D> extends Unsupported<any, any> ? K : never;
}[keyof F];

/** The fields that need an override: unsupported ones, and those the database generates. */
export type OverriddenFields<
  F extends Schema.Struct.Fields,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = UnsupportedFields<F, D> | Extract<M["db"], keyof F>;

/** Overrides for some fields, by key. */
export type FieldOverrides<
  F extends Schema.Struct.Fields,
  D extends Target = "portable",
  M extends FieldDefaults = NoDefaults,
> = {
  readonly [K in keyof F]?: FieldOverride<F, K, D, M>;
};

/** The column builders `fromSchema` makes of `F` with overrides `O`. */
export type FieldBuilders<
  F extends Schema.Struct.Fields,
  O,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = {
  readonly [K in keyof F]: K extends keyof O
    ? Exclude<O[K], undefined> extends (column: any) => infer R
      ? R
      : Exclude<O[K], undefined>
    : FieldKeyColumn<F, K, D, M>;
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

/** Overrides `fromSchema` must have (see `OverriddenFields`). */
export type RequiredOverrides<
  F extends Schema.Struct.Fields,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = {
  readonly [K in OverriddenFields<F, D, M>]-?: FieldOverride<F, K, D, M>;
};

/** What `fromSchema` says of a schema with fields that need overrides and none given. */
export interface NeedsOverrides<Keys> {
  readonly "fromSchema: these fields need an override": Keys;
}

/**
 * The arguments after the schema. A conditional rest keeps the override
 * callbacks' parameters typed: an intersection in the parameter's own type
 * loses them.
 */
export type OverrideArgs<
  TName extends string,
  F extends Schema.Struct.Fields,
  O,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = [OverriddenFields<F, D, M>] extends [never]
  ? [overrides: O, constraints?: SchemaConstraints<TName, ConstraintBuilders<F, D>, D>]
  : [
      overrides: O & RequiredOverrides<F, D, M>,
      constraints?: SchemaConstraints<TName, ConstraintBuilders<F, D>, D>,
    ];

/** With no overrides: nothing, or a type error naming the fields that need one. */
export type NoOverrideArgs<
  F extends Schema.Struct.Fields,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = [OverriddenFields<F, D, M>] extends [never]
  ? []
  : [overrides: NeedsOverrides<OverriddenFields<F, D, M>>];

/** A table from a schema. */
export type FromSchemaTable<
  TName extends string,
  F extends Schema.Struct.Fields,
  O,
  D extends Target,
  M extends FieldDefaults = NoDefaults,
> = SchemaTable<TName, FieldBuilders<F, O, D, M>, D>;

/** `fromSchema`'s signature, for a target (portable, or a dialect). */
export interface FromSchemaFn<D extends Target> {
  <
    const TName extends string,
    const F extends Schema.Struct.Fields,
    const O extends FieldOverrides<F, D>,
  >(
    name: TName,
    schema: { readonly fields: F },
    ...args: OverrideArgs<TName, F, O, D>
  ): FromSchemaTable<TName, F, O, D>;
  <const TName extends string, const F extends Schema.Struct.Fields>(
    name: TName,
    schema: { readonly fields: F },
    ...needs: NoOverrideArgs<F, D>
  ): FromSchemaTable<TName, F, {}, D>;
}

const fromFields = (
  name: string,
  schema: { readonly fields: Schema.Struct.Fields; readonly ast?: SchemaAST.AST },
  args: ReadonlyArray<unknown>,
  rule: Option.Option<SchemaRule>,
  target: Target,
  adjust?: (key: string, column: AnyColumnBuilder, overridden: boolean) => AnyColumnBuilder,
) => {
  const overrides: MutableFields = Predicate.isObject(args[0]) ? args[0] : {};
  const constraints = Option.getOrUndefined(
    Option.liftPredicate(
      args[1],
      (callback): callback is (table: any) => ReadonlyArray<AnyConstraint> =>
        Predicate.isFunction(callback),
    ),
  );
  const naming = Option.getOrUndefined(
    Option.flatMap(
      Option.flatMap(Option.fromUndefinedOr(schema.ast), (ast) =>
        annotation<TableAnnotation>(ast, "sqlTable"),
      ),
      (tableAnnotation) => Option.fromUndefinedOr(tableAnnotation.naming),
    ),
  );
  const nameOf = naming === "snake_case" ? snakeCase : naming;
  const named = (key: string, builder: AnyColumnBuilder) =>
    nameOf === undefined || builder.config.name !== undefined
      ? builder
      : builder.named(nameOf(key));
  const builders: globalThis.Record<string, AnyColumnBuilder> = {};
  Array.forEach(Record.toEntries(schema.fields), ([key, field]) => {
    const override = overrides[key];
    if (override !== undefined && !Predicate.isFunction(override)) {
      // a replacement keeps the field's name annotation, unless it names itself
      // SAFETY: an override that is not a function is a column builder, as `Overrides` types it.
      const replacement = override as AnyColumnBuilder;
      const fieldName = Option.getOrUndefined(
        // SAFETY: every field of a schema struct is a codec.
        Option.flatMap(
          annotation<ColumnAnnotation>((field as AnyCodec).ast, "sqlColumn"),
          (columnAnnotation) => Option.fromUndefinedOr(columnAnnotation.name),
        ),
      );
      builders[key] = named(
        key,
        fieldName === undefined || replacement.config.name !== undefined
          ? replacement
          : replacement.named(fieldName),
      );
      return;
    }
    // SAFETY: every field of a schema struct is a codec.
    const inferred = columnFromSchemaWith(field as AnyCodec, rule, target, key);
    const column = adjust ? adjust(key, inferred, override !== undefined) : inferred;
    builders[key] = named(
      key,
      // SAFETY: a function override maps the inferred builder to a builder, as `Overrides` types
      // it.
      Predicate.isFunction(override)
        ? (override as (c: AnyColumnBuilder) => AnyColumnBuilder)(column)
        : column,
    );
  });
  // SAFETY: `build` makes the table from the derived builders; `FromSchemaFn` states its precise
  // type.
  return build(name, name, builders, constraints) as any;
};

/** `fromSchema` for a target, trying `rule` first: for dialect packages. */
export const fromSchemaWith = <D extends Target>(target: D, rule?: SchemaRule): FromSchemaFn<D> =>
  // SAFETY: the implementation takes the arguments `FromSchemaFn`'s overloads accept, and returns
  // what they state.
  ((
    name: string,
    schema: { readonly fields: Schema.Struct.Fields; readonly ast?: SchemaAST.AST },
    ...args: globalThis.Array<unknown>
  ) => fromFields(name, schema, args, Option.fromUndefinedOr(rule), target)) as FromSchemaFn<D>;

/**
 * A table from an Effect Schema: a `Schema.Struct`, a `Schema.Class` or
 * anything with `fields`. Each field becomes a column (see
 * `Column.fromSchema`), keyed and named by its property; overrides refine
 * or replace some, and must keep the field's type:
 *
 *     class User extends Schema.Class<User>("User")({
 *       id: Schema.Int,
 *       email: Schema.String.check(Schema.isMaxLength(320)),
 *       bio: Schema.OptionFromNullOr(Schema.String),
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

// ---------------------------------------------------------------------------
// Tables from Models
// ---------------------------------------------------------------------------

type HasAppDefault<C> = "insert" extends keyof C
  ? C["insert"] extends { readonly "~type.constructor.default": "with-default" }
    ? true
    : false
  : false;

/**
 * What a `Model`'s variants say of its fields (see `FieldDefaults`): a field
 * whose `insert` variant has a constructor default is filled by the
 * application; one with a `select` but no `insert` variant
 * (`Model.GeneratedByDb`) by the database.
 */
export interface ModelDefaults<V> extends FieldDefaults {
  readonly app: {
    [K in keyof V]: V[K] extends VariantSchema.Field<infer C>
      ? HasAppDefault<C> extends true
        ? K
        : never
      : never;
  }[keyof V];
  readonly db: {
    [K in keyof V]: V[K] extends VariantSchema.Field<infer C>
      ? "select" extends keyof C
        ? "insert" extends keyof C
          ? never
          : K
        : never
      : never;
  }[keyof V];
}

/** A `Model.Class`: its `select` fields, and its variants. */
export interface AnyModel<F extends Schema.Struct.Fields = Schema.Struct.Fields, V = unknown> {
  readonly fields: F;
  readonly ast?: SchemaAST.AST;
  readonly [VariantSchema.TypeId]: V;
}

/** `fromModel`'s signature, for a target (portable, or a dialect). */
export interface FromModelFn<D extends Target> {
  <
    const TName extends string,
    const F extends Schema.Struct.Fields,
    V,
    const O extends FieldOverrides<F, D, ModelDefaults<V>>,
  >(
    name: TName,
    model: AnyModel<F, V>,
    ...args: OverrideArgs<TName, F, O, D, ModelDefaults<V>>
  ): FromSchemaTable<TName, F, O, D, ModelDefaults<V>>;
  <const TName extends string, const F extends Schema.Struct.Fields, V>(
    name: TName,
    model: AnyModel<F, V>,
    ...needs: NoOverrideArgs<F, D, ModelDefaults<V>>
  ): FromSchemaTable<TName, F, {}, D, ModelDefaults<V>>;
}

/** `fromModel` for a target, trying `rule` first: for dialect packages. */
export const fromModelWith = <D extends Target>(target: D, rule?: SchemaRule): FromModelFn<D> =>
  // SAFETY: the implementation takes the arguments `FromModelFn`'s overloads accept, and returns
  // what they state.
  ((name: string, model: AnyModel, ...args: globalThis.Array<unknown>) => {
    // SAFETY: a `Model.Class` keeps its variant fields under `VariantSchema.TypeId`.
    const variants = model[VariantSchema.TypeId] as MutableFields;
    return fromFields(
      name,
      model,
      args,
      Option.fromUndefinedOr(rule),
      target,
      (key, column, overridden) => {
        const variant = variants[key];
        if (!VariantSchema.isField(variant)) return column;
        // SAFETY: a variant field's schemas are keyed by variant name.
        const insert = Record.get(
          variant.schemas as Readonly<globalThis.Record<string, Schema.Top>>,
          "insert",
        );
        if (Option.isNone(insert)) {
          if (!overridden)
            throw new DeclarationError({
              message: `Table.fromModel: field ${jsonText(key)} is generated by the database; override it with how (e.g. (c) => c.primaryKey().autoIncrement(), or .defaultSql(...))`,
            });
          return column;
        }
        return Option.match(Option.fromUndefinedOr(insert.value.ast.context?.constructorDefault), {
          onNone: () => column,
          onSome: (made) => column.defaultEffect(Effect.orDie(made)),
        });
      },
    );
  }) as FromModelFn<D>;

/**
 * A table from an `effect/schema` `Model.Class`: `fromSchema` over its
 * `select` fields, reading what its variants say of them:
 *
 *     class Post extends Model.Class<Post>("Post")({
 *       id: Model.GeneratedByDb(Schema.Int),
 *       title: Schema.String,
 *       createdAt: Model.DateTimeInsertFromDate,
 *     }) {}
 *
 *     const posts = Table.fromModel("posts", Post, {
 *       id: (c) => c.primaryKey().autoIncrement(),
 *     })
 *
 * - A field the database generates (`Model.GeneratedByDb`: no `insert`
 *   variant) needs an override saying how, a default or an auto-increment,
 *   and is then optional on insert.
 * - A field whose `insert` variant has a constructor default
 *   (`Model.DateTimeInsert`, `Model.UuidV4Insert`...) gets it as the
 *   column's `defaultEffect`, so it is optional on insert too, and runs
 *   with the services of the fiber that runs the insert.
 * - Fields with no `select` variant have no column.
 *
 * The same class then works with `SqlModel.makeRepository`.
 */
export const fromModel: FromModelFn<"portable"> = fromModelWith("portable");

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
  const metaResult = meta(table);
  return {
    ...table,
    [TableTypeId]: { ...metaResult, dependsOn: [...(metaResult.dependsOn ?? []), ...objects] },
  };
};

/**
 * The table's identity in its database: `core.node` for a table in a
 * namespace, its SQL name otherwise. Routing and migrations key on it.
 */
export const qualifiedName = (table: AnyTable): string => {
  const tableMeta = meta(table);
  return tableMeta.namespace === undefined
    ? tableMeta.sqlName
    : `${tableMeta.namespace}.${tableMeta.sqlName}`;
};

/**
 * Re-bind a table under another name, for self joins:
 *
 *     const author = Table.alias(users, "author")
 *     // FROM "users" AS "author"; author.id is Expr<number, "author">
 */
export const alias = <T extends AnyTable, const A extends string>(
  table: T,
  aliasName: A,
): Table<A, RebindColumns<A, Columns<T>>, SqlName<T>> & DialectOf<T> => {
  const metaResult = meta(table);
  const defs: globalThis.Record<string, { schema: AnyCodec; config: ColumnConfig }> = {};
  Array.forEach(Record.toEntries(metaResult.columns), ([key, col]) => {
    defs[key] = { schema: col.codec, config: col.config };
  });
  // SAFETY: `build` copies the table's columns under the alias; the declared result is their
  // rebound type.
  return build(aliasName, metaResult.sqlName, defs, undefined, metaResult.namespace) as any;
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
  { readonly [K in RequiredInsertKeys<Columns<T>>]: WriteValue<ExprType<Columns<T>[K]>> } & {
    readonly [K in OptionalInsertKeys<Columns<T>>]?: WriteValue<ExprType<Columns<T>[K]>>;
  }
>;

/** What `update(table).set(...)` accepts: a value, or an expression over the same table. */
export type Update<T extends AnyTable> = {
  readonly [K in WritableKeys<Columns<T>>]?:
    | WriteValue<ExprType<Columns<T>[K]>>
    | Expr<ExprType<Columns<T>[K]>, Scope<T>>;
};

/**
 * A value written to a column: a nullable column takes an `Option`
 * (`Option.none()` writes NULL) or the value itself.
 */
export type WriteValue<T> = IsNullable<T> extends true ? NonNull<T> | T : T;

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
  transform: (c: AnyColumn) => Schema.Top,
  writableOnly = false,
) =>
  Record.map(
    Record.filter(
      meta(table).columns,
      (anyColumn) => !(writableOnly && writtenByDatabase(anyColumn)),
    ),
    transform,
  );

/** Generated columns and `GENERATED ALWAYS` identity columns: never written. */
const writtenByDatabase = (anyColumn: AnyColumn) =>
  anyColumn.config.generated !== undefined || anyColumn.config.identity?.always === true;

const isOptionalOnInsert = (anyColumn: AnyColumn) =>
  !anyColumn.config.notNull ||
  anyColumn.config.autoIncrement ||
  anyColumn.config.identity !== undefined ||
  anyColumn.config.defaultValue !== undefined ||
  anyColumn.config.defaultSql !== undefined ||
  anyColumn.config.defaultFn !== undefined ||
  anyColumn.config.defaultEffect !== undefined;

const selectSchemas = new WeakMap<AnyTable, Schema.Top>();

/**
 * The decoded row as a Schema. Its `Encoded` side is the driver row. One
 * schema per table, so its compiled decoder is reused.
 */
export const selectSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<SelectFields<Columns<T>>> => {
  let schema = selectSchemas.get(table);
  if (schema === undefined) {
    schema = Schema.Struct(mapColumns(table, (anyColumn) => anyColumn.schema));
    selectSchemas.set(table, schema);
  }
  // SAFETY: the schema is built from the table's columns, so it decodes `Select<T>`.
  return schema as any;
};

/** The insert payload as a Schema, e.g. to validate an HTTP request body. */
export const insertSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<InsertFields<Columns<T>>> =>
  // SAFETY: the struct is built from the table's columns, optional where an insert may leave them
  // out.
  Schema.Struct(
    mapColumns(
      table,
      (anyColumn) =>
        isOptionalOnInsert(anyColumn) ? Schema.optionalKey(anyColumn.schema) : anyColumn.schema,
      true,
    ),
  ) as any;

/** A partial update payload as a Schema. */
export const updateSchema = <T extends AnyTable>(
  table: T,
): Schema.Struct<UpdateFields<Columns<T>>> =>
  // SAFETY: the struct is built from the table's columns, each optional.
  Schema.Struct(
    mapColumns(table, (anyColumn) => Schema.optionalKey(anyColumn.schema), true),
  ) as any;

/** A column's value as JSON: its decoded type, encoded the way `Schema.toCodecJson` does. */
type JsonOf<S extends Schema.Top> =
  S extends Schema.OptionFromNullOr<infer X extends AnyCodec>
    ? Schema.OptionFromNullOr<Schema.toCodecJson<Schema.toType<X>>>
    : Schema.toCodecJson<Schema.toType<S>>;

// A nullable column is `null` in JSON, not a tagged `Option`.
const jsonOf = (schema: Schema.Top): Schema.Top =>
  // SAFETY: a column's schema is a codec.
  isNullable(schema as AnyCodec)
    ? Schema.OptionFromNullOr(jsonOf(nonNull(schema as AnyCodec)))
    : Schema.toCodecJson(Schema.toType(schema));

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
  // SAFETY: the struct is built from the table's columns, each encoded to JSON as `JsonOf` states.
  Schema.Struct(mapColumns(table, (anyColumn) => jsonOf(anyColumn.schema))) as any;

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
  const out: MutableFields = {};
  Array.forEach(Record.toEntries(meta(table).columns), ([key, anyColumn]) => {
    const json = jsonOf(anyColumn.schema);
    out[key] = writtenByDatabase(anyColumn)
      ? Model.Field({ select: anyColumn.schema, json })
      : Model.Field({
          select: anyColumn.schema,
          insert: isOptionalOnInsert(anyColumn)
            ? Schema.optionalKey(anyColumn.schema)
            : anyColumn.schema,
          update: anyColumn.schema,
          json,
          jsonCreate: isOptionalOnInsert(anyColumn) ? Schema.optionalKey(json) : json,
          jsonUpdate: json,
        });
  });
  // SAFETY: `out` has a field for each column, built as `ModelFields` states.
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
  const tableMeta = meta(table);
  const all = Record.values(tableMeta.columns);
  const pk = constraints(table).find((constraint) => Predicate.isTagged(constraint, "PrimaryKey"));
  if (pk)
    return pk.columns.flatMap((keyColumn) =>
      all.filter((anyColumn) => anyColumn.name === keyColumn.name),
    );
  return all.filter((anyColumn) => anyColumn.config.primaryKey);
};

/** A unique constraint, declared on a column (`.unique()`) or the table. */
export interface UniqueConfig {
  /** The declared name; none for the dialect's default. */
  readonly name: Option.Option<string>;
  readonly columns: ReadonlyArray<AnyColumn>;
  readonly nullsNotDistinct: boolean;
}

/** A foreign key, declared on a column (`.references(...)`) or the table. */
export interface ForeignKeyConfig {
  /** The declared name; none for the dialect's default. */
  readonly name: Option.Option<string>;
  readonly columns: ReadonlyArray<AnyColumn>;
  /** The referenced columns, in key order. */
  readonly foreignColumns: ReadonlyArray<KeyColumn>;
  readonly onDelete: Option.Option<ReferentialAction>;
  readonly onUpdate: Option.Option<ReferentialAction>;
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
  const metaResult = meta(table);
  const all = Record.values(metaResult.columns);
  const own = (keys: ReadonlyArray<KeyColumn>) =>
    keys.flatMap((key) => all.filter((anyColumn) => anyColumn.name === key.name));
  const declared = constraints(table);
  return {
    name: metaResult.name,
    sqlName: metaResult.sqlName,
    // SAFETY: the table's columns are `Columns<T>`; `meta` returns them untyped.
    columns: metaResult.columns as Columns<T>,
    primaryKey: primaryKeyColumns(table),
    uniques: [
      ...all
        .filter((anyColumn) => anyColumn.config.unique)
        .map((anyColumn) => ({
          name: Option.none(),
          columns: [anyColumn],
          nullsNotDistinct: false,
        })),
      ...declared.flatMap((anyConstraint) =>
        Predicate.isTagged(anyConstraint, "Unique")
          ? [
              {
                name: anyConstraint.name,
                columns: own(anyConstraint.columns),
                nullsNotDistinct: anyConstraint.nulls === "not distinct",
              },
            ]
          : [],
      ),
    ],
    foreignKeys: [
      ...all.flatMap((anyColumn) => {
        if (!anyColumn.config.references) return [];
        const options = anyColumn.config.referenceOptions;
        return [
          {
            name: Option.fromUndefinedOr(options?.name),
            columns: [anyColumn],
            foreignColumns: [anyColumn.config.references()],
            onDelete: Option.fromUndefinedOr(options?.onDelete),
            onUpdate: Option.fromUndefinedOr(options?.onUpdate),
          },
        ];
      }),
      ...declared.flatMap((anyConstraint) =>
        Predicate.isTagged(anyConstraint, "ForeignKey")
          ? [
              {
                name: anyConstraint.name,
                columns: own(anyConstraint.columns),
                foreignColumns: anyConstraint.foreignColumns,
                onDelete: anyConstraint.onDelete,
                onUpdate: anyConstraint.onUpdate,
              },
            ]
          : [],
      ),
    ],
    checks: declared.filter((anyConstraint): anyConstraint is Check =>
      Predicate.isTagged(anyConstraint, "Check"),
    ),
  };
};

/**
 * A column by its key in the table definition or its SQL name, for code that
 * only knows names at run time. See `Database.table`.
 */
export const column = (table: AnyTable, name: string): Option.Option<AnyColumn> => {
  const columns = meta(table).columns;
  const byKey = Object.hasOwn(columns, name) ? columns[name] : undefined;
  return Option.fromUndefinedOr(
    byKey ?? Record.values(columns).find((value) => value.name === name),
  );
};

/** The primary key column, if the key is a single column. */
export const primaryKey = (table: AnyTable): Option.Option<AnyColumn> => {
  const pks = primaryKeyColumns(table);
  return pks.length === 1 ? Array.head(pks) : Option.none();
};

/** @internal The primary key column; throws, naming `what` needs it, when there isn't exactly one. */
export const requirePrimaryKey = (table: AnyTable, what: string): AnyColumn =>
  Option.getOrElse(primaryKey(table), () => {
    throw new DeclarationError({
      message: `${what} needs exactly one primary key column on "${meta(table).name}"`,
    });
  });

/** The columns of a relation derived from a query (a view or a subquery), typed by its row. */
export type DerivedColumns<TName extends string, Row> = {
  readonly [K in keyof Row]: Column<TName, Schema.Codec<Row[K], any, never, never>, true, false>;
};

const derivedConfig = (name: string): ColumnConfig => ({
  sqlType: "",
  name,
  notNull: true,
  primaryKey: false,
  autoIncrement: false,
  unique: false,
  dependsOn: [],
});

/**
 * @internal A table-like value over the result of a query: a view (`sqlName`
 * is its name) or a subquery in FROM (`source` is its SQL, `sqlName` empty).
 */
export const unsafeMakeDerived = (
  name: string,
  columns: globalThis.Record<string, AnyCodec>,
  options: {
    readonly sqlName: string;
    readonly source?: Node;
    readonly cte?: {
      readonly body: Node;
      readonly recursive: boolean;
      readonly materialized?: boolean;
      readonly writes?: string;
      readonly clauses?: Node;
    };
    readonly namespace?: string;
    readonly reads?: ReadonlyArray<string>;
    /** The SQL names of the columns whose names are not their keys. */
    readonly names?: globalThis.Record<string, string>;
  } = { sqlName: name },
): AnyTable => {
  const defs: globalThis.Record<string, { schema: AnyCodec; config: ColumnConfig }> = {};
  Array.forEach(Record.toEntries(columns), ([key, schema]) => {
    defs[key] = { schema, config: derivedConfig(options.names?.[key] ?? key) };
  });
  const table = build(name, options.sqlName, defs, undefined, options.namespace);
  // SAFETY: the derived table keeps every member of the built one, plus its source, CTE and reads.
  return {
    ...table,
    [TableTypeId]: {
      // SAFETY: a table's metadata is an object.
      ...(table[TableTypeId] as object),
      ...definedKeys({ source: options.source, cte: options.cte, reads: options.reads }),
    },
  } as AnyTable;
};
