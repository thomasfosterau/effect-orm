/**
 * Column builders.
 *
 * A column is defined by an Effect `Schema` codec: its `Type` is what your
 * program sees, its `Encoded` side is what the driver stores. That one codec
 * drives row decoding, parameter encoding and the derived table schemas.
 *
 * Columns are NOT NULL by default (unlike Drizzle). Call `.nullable()` to opt
 * in to NULL, which reads and writes as `Option.none()`.
 *
 * This module's types are the SQL-standard ones every dialect has
 * (`integer`, `text`, `boolean`, `timestamp`...), stored and read the same
 * way on each: a table of only these is portable, and accepts standard SQL
 * alone. The dialect packages re-export them as columns of their dialect,
 * next to their own types (`Pg.Column.jsonb`, `Sqlite.Column.json`...), and
 * `custom(sqlType, codec)` takes any other.
 */
import { jsonText } from "./internal/json.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as Predicate from "effect/Predicate";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isMaxChars } from "./internal/maxChars.ts";
import { DateText } from "./internal/dateText.ts";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type * as Dialect from "./Dialect.ts";
import { BigIntFromInt, type Expr, orBigInt, SqlInt } from "./Expr.ts";
import { Float, FloatOrText } from "./internal/float.ts";
import type { JsonCodec, JsonInfo } from "./Json.ts";
import type * as Requirement from "./Requirement.ts";
import { defined, definedKeys } from "./internal/defined.ts";
import * as Array from "effect/Array";
import * as Option from "effect/Option";

/** A codec with no service requirements. */
export type AnyCodec = Schema.Codec<any, any, never, never>;

/** Anything that looks like a column with decoded type `T` (used by `references`). */
export interface ColumnRef<out T> {
  readonly _tag: "Column";
  readonly table: string;
  /** The Postgres schema of the column's table, if not the default one. */
  readonly namespace?: string;
  readonly name: string;
  readonly codec: Schema.Codec<T, any, never, never>;
}

/** What a foreign key does when the referenced row is deleted or its key updated. */
export type ReferentialAction = "cascade" | "restrict" | "no action" | "set null" | "set default";

export interface ReferenceOptions {
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
  /** The constraint's name. Defaults to Postgres's `<table>_<column>_fkey`. */
  readonly name?: string;
}

/**
 * A Postgres sequence's options (`CREATE SEQUENCE`, and an identity
 * column's sequence). Left out, each takes Postgres's default.
 */
export interface SequenceOptions {
  readonly increment?: number | bigint;
  readonly minValue?: number | bigint;
  readonly maxValue?: number | bigint;
  readonly start?: number | bigint;
  /** How many values to preallocate. */
  readonly cache?: number | bigint;
  /** Wrap around at the limit instead of failing. */
  readonly cycle?: boolean;
}

/** A Postgres identity column (see `ColumnBuilder.identity`). */
export interface IdentityOptions extends SequenceOptions {
  /**
   * `GENERATED ALWAYS`: the database always assigns the value, so the
   * column is left out of inserts and updates. The default is `BY DEFAULT`,
   * where an insert may give one.
   */
  readonly always?: boolean;
}

export interface ColumnConfig {
  readonly sqlType: string;
  readonly name?: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly autoIncrement: boolean;
  /** The column's collation as SQL (`collate(...)`). */
  readonly collation?: string;
  /** The column's comment (`comment(...)`). */
  readonly comment?: string;
  /** Set for Postgres identity columns (`identity(...)`). */
  readonly identity?: IdentityOptions;
  readonly unique: boolean;
  /** Encoded once at DDL time and used as the SQL `DEFAULT`. */
  readonly defaultValue?: { readonly value: unknown };
  /** A raw SQL default expression, e.g. `CURRENT_TIMESTAMP`. */
  readonly defaultSql?: string;
  /** Application side default, evaluated for every inserted row. */
  readonly defaultFn?: () => unknown;
  /** Application side default as an effect, run for every inserted row when the insert runs. */
  readonly defaultEffect?: Effect.Effect<unknown>;
  readonly references?: () => ColumnRef<unknown>;
  readonly referenceOptions?: ReferenceOptions;
  /**
   * Schema objects the column's type needs, e.g. a Postgres enum type. The
   * migrator creates them before the table.
   */
  readonly dependsOn: ReadonlyArray<object>;
  /** Set for JSON columns: what the typed functions in `Json` need. */
  readonly json?: JsonInfo;
  /** Set for generated columns. */
  readonly generated?: {
    readonly expression: string | Expr<unknown, any> | (() => Expr<unknown, any>);
    readonly mode: "stored" | "virtual";
  };
  /**
   * Read the column as `CAST(column AS <readAs>)`. For types a driver cannot
   * parse (e.g. `tsvector` or `vector` on `@effect/sql-pg`): the codec then
   * decodes the cast's text.
   */
  readonly readAs?: string;
}

export class ColumnBuilder<
  out S extends AnyCodec,
  out NotNull extends boolean = true,
  out HasDefault extends boolean = false,
  out PrimaryKey extends boolean = false,
  out Generated extends boolean = false,
  out Ref = never,
> {
  declare readonly _Generated: Generated;
  /** The column a foreign key references (see `references`), for `Relation`. */
  declare readonly _Ref: Ref;
  declare readonly _NotNull: NotNull;
  declare readonly _HasDefault: HasDefault;
  declare readonly _PrimaryKey: PrimaryKey;

  constructor(
    readonly schema: S,
    readonly config: ColumnConfig,
  ) {}

  private with<N extends boolean, D extends boolean, P extends boolean>(
    patch: Partial<ColumnConfig>,
  ): ColumnBuilder<S, N, D, P, Generated, Ref> {
    return new ColumnBuilder(this.schema, { ...this.config, ...patch });
  }

  /** Override the database column name (defaults to the property key). */
  named(name: string): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({ name });
  }

  /**
   * Allow `NULL`: the column decodes to `Option<T>` (`Option.none()` for NULL),
   * is written as an `Option`, and becomes optional on insert.
   */
  nullable(): ColumnBuilder<S, false, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with(
      defined<Partial<ColumnConfig>>({
        notNull: false,
        json: this.config.json ? { ...this.config.json, nullable: true } : undefined,
      }),
    );
  }

  primaryKey(): ColumnBuilder<S, NotNull, HasDefault, true, Generated, Ref> {
    return this.with({ primaryKey: true });
  }

  /** `INTEGER PRIMARY KEY AUTOINCREMENT`; the column becomes optional on insert. */
  autoIncrement(): ColumnBuilder<S, NotNull, true, true, Generated, Ref> {
    return this.with({ primaryKey: true, autoIncrement: true });
  }

  /**
   * A Postgres identity column: `GENERATED BY DEFAULT AS IDENTITY`, or with
   * `always: true`, `GENERATED ALWAYS AS IDENTITY`, which the database
   * always assigns (so the column is not written by inserts and updates).
   * The other options set its sequence:
   *
   *     id: Pg.Column.bigint().identity({ always: true, start: 1000 }).primaryKey()
   *
   * Unlike `autoIncrement()`, it does not make the column the primary key.
   */
  identity(
    options: IdentityOptions & { readonly always: true },
  ): ColumnBuilder<Dialect.With<S, "postgres">, NotNull, HasDefault, PrimaryKey, true, Ref>;
  identity(
    options?: IdentityOptions & { readonly always?: false },
  ): ColumnBuilder<Dialect.With<S, "postgres">, NotNull, true, PrimaryKey, Generated, Ref>;
  identity(options: IdentityOptions = {}): unknown {
    return this.with({ identity: options });
  }

  /**
   * `COLLATE`: how the column's text compares and sorts. A string names a
   * built-in collation (`"C"`, `"und-x-icu"` on Postgres; `"NOCASE"`,
   * `"RTRIM"` on SQLite); a declared `Pg.Collation` is created first.
   *
   *     email: Column.text().collate("NOCASE")
   */
  collate(
    collation: string | CollationRef,
  ): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({
      collation: collationSql(collation),
      ...definedKeys({
        dependsOn: Predicate.isString(collation)
          ? undefined
          : [...this.config.dependsOn, collation],
      }),
    });
  }

  unique(): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({ unique: true });
  }

  /**
   * A comment on the column (`COMMENT ON COLUMN` on Postgres), for the
   * people and tools reading the schema. SQLite keeps no comments: there it
   * is left out, and changing it changes nothing.
   */
  comment(text: string): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({ comment: text });
  }

  /** A typed default. It is encoded with the column's schema. */
  default(value: S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    return this.with({ defaultValue: { value } });
  }

  /**
   * A raw SQL default expression. `dependsOn` names the schema objects it
   * uses (a sequence, a function), which the migrator creates first; a
   * `Pg.Sequence.nextvalDefault(seq)` carries its own.
   */
  defaultSql(
    expression: string | SqlDefault,
    options?: { readonly dependsOn?: ReadonlyArray<object> },
  ): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    const sql = Predicate.isString(expression) ? expression : expression.sql;
    const deps = [
      ...(Predicate.isString(expression) ? [] : expression.dependsOn),
      ...(options?.dependsOn ?? []),
    ];
    return this.with({
      defaultSql: sql,
      ...definedKeys({
        dependsOn: Array.isReadonlyArrayNonEmpty(deps)
          ? [...this.config.dependsOn, ...deps]
          : undefined,
      }),
    });
  }

  /**
   * An application side default, evaluated per inserted row when the insert
   * runs (like Drizzle's `$defaultFn`).
   */
  defaultFn(fn: () => S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    const { defaultEffect: _, ...config } = this.config;
    return new ColumnBuilder(this.schema, { ...config, defaultFn: fn });
  }

  /**
   * An application side default as an effect, run per inserted row when the
   * insert runs, in the fiber that runs it: it may be asynchronous and reads
   * the caller's services (`Clock`, `Random`, ...). `toSQL()` previews and
   * function bodies can't run it, and leave the column out.
   *
   *     createdAt: Column.timestamp().defaultEffect(DateTime.now)
   */
  defaultEffect(
    effect: Effect.Effect<S["Type"]>,
  ): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    const { defaultFn: _, ...config } = this.config;
    return new ColumnBuilder(this.schema, { ...config, defaultEffect: effect });
  }

  /**
   * A foreign key. The referenced column must have the same decoded type.
   *
   *     authorId: Column.integer().references(() => users.id, { onDelete: "cascade" })
   */
  references<R extends ColumnRef<S["Type"]>>(
    ref: () => R,
    options?: ReferenceOptions,
  ): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, R> {
    return new ColumnBuilder(
      this.schema,
      defined<ColumnConfig>({
        ...this.config,
        references: ref,
        referenceOptions: options,
      }),
    );
  }

  /**
   * An array of this column's type (Postgres): `text[]`, decoding to a
   * `ReadonlyArray`. Call it before `.nullable()`, `.default(...)` and the
   * like, which then apply to the array. Chain it for more dimensions.
   * Elements must be types the driver parses itself (numbers, text,
   * booleans, timestamps...), not enums or domains.
   */
  array(): ColumnBuilder<
    Requirement.With<Schema.$Array<S>, Requirement.Of<S>>,
    NotNull,
    HasDefault,
    PrimaryKey,
    Generated,
    Ref
  > {
    return new ColumnBuilder(
      // SAFETY: the array column's codec decodes arrays of the element's type, as the builder's
      // type states.
      Schema.Array(this.schema) as any,
      defined<ColumnConfig>({
        ...this.config,
        sqlType: `${this.config.sqlType}[]`,
        json: undefined,
      }),
    );
  }

  /**
   * A generated column: `GENERATED ALWAYS AS (expression) STORED`. The
   * database computes it, so it is left out of inserts and updates. The
   * expression may be a thunk, to use the table's own columns:
   *
   *     search: Column.custom("tsvector", Schema.String).generatedAlwaysAs(
   *       // The annotation breaks the cycle between `docs` and its own column.
   *       (): Expr<unknown, string> => sql`to_tsvector('english', ${docs.title})`,
   *     )
   *
   * `mode: "virtual"` (computed on read) is for SQLite and Postgres 18+.
   */
  generatedAlwaysAs(
    expression: string | Expr<unknown, any> | (() => Expr<unknown, any>),
    options?: { readonly mode?: "stored" | "virtual" },
  ): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, true, Ref> {
    return new ColumnBuilder(this.schema, {
      ...this.config,
      generated: { expression, mode: options?.mode ?? "stored" },
    });
  }
}

/**
 * A declared collation (`Pg.Collation.make`): its name as SQL, quoted and
 * qualified. A plain string names a built-in one instead.
 */
export interface CollationRef {
  readonly collation: string;
}

/** A collation's name as SQL: a string is quoted, a declared one is already. */
export const collationSql = (current: string | CollationRef): string =>
  Predicate.isString(current) ? `"${current.replaceAll('"', '""')}"` : current.collation;

/** A SQL default with the schema objects it needs (see `defaultSql`). */
export interface SqlDefault {
  readonly sql: string;
  readonly dependsOn: ReadonlyArray<object>;
}

export type AnyColumnBuilder = ColumnBuilder<AnyCodec, boolean, boolean, boolean, boolean, unknown>;

const base = (sqlType: string): ColumnConfig => ({
  sqlType,
  notNull: true,
  primaryKey: false,
  autoIncrement: false,
  unique: false,
  dependsOn: [],
});

/** Any codec, stored with the given SQL type. The escape hatch for everything else. */
export const custom = <S extends AnyCodec>(
  sqlType: string,
  schema: S,
  options?: {
    readonly dependsOn?: ReadonlyArray<object>;
    readonly json?: Pick<JsonInfo, "kind" | "schema">;
    readonly readAs?: string;
  },
): ColumnBuilder<S> =>
  new ColumnBuilder(
    schema,
    defined<ColumnConfig>({
      ...base(sqlType),
      dependsOn: options?.dependsOn ?? [],
      readAs: options?.readAs,
      json: options?.json ? { ...options.json, nullable: false } : undefined,
    }),
  );

// ---------------------------------------------------------------------------
// SQL-standard types
// ---------------------------------------------------------------------------
//
// Each SQL type name means the same on Postgres and, by SQLite's affinity
// rules, on SQLite. Values are encoded to what Postgres takes; SQLite binds
// booleans as 0/1 and dates as epoch milliseconds (`Dialect.bind`). Each
// codec decodes what either dialect's drivers return.

/** An integer, decoded as a `number` (exact up to `Number.MAX_SAFE_INTEGER`). */
export const integer = () => custom("integer", SqlInt);

const BigIntValue = Schema.Union([Schema.BigInt, Schema.BigIntFromString, BigIntFromInt]);

/** A 64-bit integer, decoded as a `bigint`. */
export const bigint = () => custom("bigint", BigIntValue);

const Real = FloatOrText;

/** A double-precision float (`REAL` affinity on SQLite). */
export const real = () => custom("double precision", Real);

export const text = () => custom("text", Schema.String);

/**
 * `varchar(length)`. The length is checked when a value is encoded, since
 * SQLite does not enforce it.
 */
export const varchar = (length?: number) =>
  length === undefined
    ? custom("varchar", Schema.String)
    : custom(`varchar(${length})`, Schema.String.check(isMaxChars(length)));

/** A text column restricted to a set of literals, e.g. `literals(["draft", "published"])`. */
export const literals = <const L extends ReadonlyArray<string>>(values: L) =>
  custom("text", Schema.Literals(values));

// Union members whose encoded sides differ in `typeof`, so a union decodes a
// cell with the one member that can read it. The first member encodes.
const Bool = Schema.Union([
  Schema.Boolean,
  Schema.BooleanFromBit,
  Schema.Literals([0n, 1n]).pipe(
    Schema.decodeTo(
      Schema.Boolean,
      SchemaTransformation.transform({
        decode: (bit) => bit === 1n,
        encode: (bool) => (bool ? 1n : 0n),
      }),
    ),
  ),
]);

/** A boolean: `boolean` on Postgres, 0/1 on SQLite. */
export const boolean = () => custom("boolean", Bool);

/**
 * `Schema.DateTimeUtcFromDate`, read only from an object. A `Date` is a
 * declaration, which a union tries against any input; behind `ObjectKeyword`
 * a number or a string skips it. Typed by what it encodes to, a `Date`.
 */
// SAFETY: the transformation decodes a `Date` object to a `DateTime.Utc`.
const DateTimeUtcFromDateObject = Schema.ObjectKeyword.pipe(
  Schema.decodeTo(Schema.DateTimeUtcFromDate, SchemaTransformation.passthrough({ strict: false })),
) as Schema.Codec<DateTime.Utc, Date, never, never>;

// Inside JSON (`Json.object`, `Relation.json`) Postgres renders a timestamp
// as ISO 8601 text, so that decodes too.
const Instant = Schema.Union([
  DateTimeUtcFromDateObject,
  orBigInt(Schema.DateTimeUtcFromMillis),
  Schema.DateTimeUtcFromString,
]);

/**
 * A point in time, decoded as a `DateTime.Utc`: `timestamp with time zone`
 * on Postgres, epoch milliseconds on SQLite.
 */
export const timestamp = () => custom("timestamp with time zone", Instant);

/** A calendar date with no time zone, as its `YYYY-MM-DD` text. */
export const date = () => custom("date", DateText);

const DecimalText: Schema.Codec<string, string | number> = Schema.Union([
  Schema.String,
  Float,
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => String(value),
      encode: (value) => value,
    }),
  ),
);

/**
 * An exact decimal, as its text so no precision is lost on Postgres.
 * SQLite stores it with `NUMERIC` affinity: as an integer or a double.
 */
export const numeric = (precision?: number, scale?: number) =>
  custom(
    precision === undefined
      ? "numeric"
      : scale === undefined
        ? `numeric(${precision})`
        : `numeric(${precision}, ${scale})`,
    DecimalText,
  );

// ---------------------------------------------------------------------------
// Columns from Effect Schemas
// ---------------------------------------------------------------------------
//
// A column's codec encodes to what the driver stores, the same convention
// as effect/sql's `SqlModel`. So a domain schema's field can be a column's
// codec as it is: its encoded side picks the SQL type. The field is composed
// onto the storage codec of that type (`Bool`, `SqlInt`, `Instant`...), so
// what each driver returns (SQLite's 0/1 booleans, bigint integers) still
// decodes.

/**
 * What a schema's annotations may say of its column, for `fromSchema`:
 *
 *     Schema.String.annotate({ sqlColumn: { name: "display_name", type: "citext" } })
 *
 * `name` is the column's SQL name (`.named(...)`); `type` its SQL type, the
 * field still its codec. Neither changes a type, so keys, defaults and
 * references stay in `fromSchema`'s overrides.
 */
export interface ColumnAnnotation {
  readonly name?: string;
  readonly type?: string;
}

/**
 * What a struct's or class's annotations may say of its table, for
 * `Table.fromSchema` and `Table.fromModel`: `naming` names the columns of
 * fields with no `sqlColumn.name` (and no `.named(...)` override).
 *
 *     class User extends Schema.Class<User>("User")({ ... }, { sqlTable: { naming: "snake_case" } }) {}
 */
export interface TableAnnotation {
  readonly naming?: "snake_case" | ((key: string) => string);
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly sqlColumn?: ColumnAnnotation;
      readonly sqlTable?: TableAnnotation;
    }
  }
}

/**
 * An annotation of a schema, wherever on it: its own annotations, then its
 * checks' (an `.annotate(...)` after `.check(...)` lands on the last check).
 */
export const annotation = <A>(ast: SchemaAST.AST, key: string): Option.Option<A> =>
  Array.findLast(
    [ast.annotations, ...(ast.checks ?? []).map((check) => check.annotations)],
    // SAFETY: the caller names the annotation's type along with its key.
    (annotations) => Option.map(Option.fromUndefinedOr(annotations?.[key]), (value) => value as A),
  );

/** `snake_case` for a camelCase key: `createdAt` -> `created_at`, `userID` -> `user_id`. */
export const snakeCase = (key: string): string =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();

/** Where a column inferred from a schema is stored: any dialect, or one. */
export type Target = "portable" | Dialect.Name;

/**
 * A field `fromSchema` can't store in `D` by itself. `Table.fromSchema`
 * then requires an override for its key.
 */
export interface Unsupported<D extends Target, Encoded> {
  readonly _tag: "Unsupported";
  readonly target: D;
  readonly encoded: Encoded;
}

/** `Schema.OptionFromNullOr(X)` as `X`: a column's codec never includes NULL. */
export type NonNull<S> = S extends Schema.OptionFromNullOr<infer X extends AnyCodec> ? X : S;

type IsOptional<S> = S extends { readonly "~type.optionality": "optional" }
  ? true
  : S extends { readonly "~encoded.optionality": "optional" }
    ? true
    : false;

type Scalar<E> = [E] extends [string]
  ? true
  : [E] extends [number]
    ? true
    : [E] extends [boolean]
      ? true
      : [E] extends [bigint]
        ? true
        : [E] extends [DateTime.Utc]
          ? true
          : false;

type Stamp<S, D extends Target> = D extends Dialect.Name ? Dialect.With<S, D> : S;

type Stored<S extends AnyCodec, E, D extends Target> =
  Scalar<E> extends true
    ? NonNull<S>
    : D extends "postgres"
      ? [E] extends [Date | Uint8Array]
        ? Stamp<NonNull<S>, D>
        : [E] extends [object]
          ? Stamp<JsonCodec<"jsonb", NonNull<S>>, D>
          : never
      : D extends "sqlite"
        ? [E] extends [Uint8Array]
          ? Stamp<NonNull<S>, D>
          : [E] extends [Date]
            ? never
            : [E] extends [object]
              ? Stamp<JsonCodec<"json", NonNull<S>>, D>
              : never
        : never;

/**
 * The column `fromSchema` makes of a field, typed: its codec is the field
 * (without `OptionFromNullOr`), nullable when the field encodes `null`.
 * `Unsupported` when the field can't be stored in `D` without saying how.
 */
export type FromSchema<S extends AnyCodec, D extends Target = "portable"> =
  IsOptional<S> extends true
    ? Unsupported<D, S["Encoded"]>
    : null extends S["Encoded"]
      ? S extends Schema.OptionFromNullOr<any>
        ? [Stored<S, Exclude<S["Encoded"], null>, D>] extends [never]
          ? Unsupported<D, S["Encoded"]>
          : ColumnBuilder<Stored<S, Exclude<S["Encoded"], null>, D>, false>
        : Unsupported<D, S["Encoded"]>
      : [Stored<S, S["Encoded"], D>] extends [never]
        ? Unsupported<D, S["Encoded"]>
        : ColumnBuilder<Stored<S, S["Encoded"], D>>;

/**
 * A dialect's own rule for `fromSchema`: the column for a field (never
 * `OptionFromNullOr`) whose encoded side is `encoded`, or `undefined` to fall back to
 * the portable rules.
 */
export type SchemaRule = (
  field: AnyCodec,
  encoded: SchemaAST.AST,
) => Option.Option<AnyColumnBuilder>;

type Representation = { readonly id: string; readonly payload: any };

const representationOf = (
  annotations: SchemaAST.AST["annotations"],
): Option.Option<Representation> =>
  Option.map(
    Option.fromUndefinedOr(annotations?.["representation"]),
    // SAFETY: Schema annotates its checks and declarations' `representation` with this shape.
    (representation) => representation as Representation,
  );

const checkIds = (ast: SchemaAST.AST): ReadonlyArray<Representation> =>
  (ast.checks ?? []).flatMap((check) => Array.fromOption(representationOf(check.annotations)));

/** The id of a checked or declared schema (`effect/schema/isInt`, `effect/schema/Date`...). */
export const schemaIds = (ast: SchemaAST.AST): ReadonlyArray<string> => [
  ...Array.fromOption(
    Option.map(representationOf(ast.annotations), (representation) => representation.id),
  ),
  ...checkIds(ast).map((representation) => representation.id),
];

/** `storage`, decoding on to `field` (whose encoded side is `storage`'s decoded side). */
export const composeStorage = (storage: AnyCodec, field: AnyCodec): AnyCodec =>
  // SAFETY: `field`'s encoded side is `storage`'s decoded side, as the caller guarantees.
  storage.pipe(Schema.decodeTo(field as Schema.Codec<unknown, unknown>));

const literalKind = (ast: SchemaAST.AST): Option.Option<"string" | "number" | "boolean"> => {
  const members = SchemaAST.isLiteral(ast) ? [ast] : SchemaAST.isUnion(ast) ? ast.types : [];
  if (
    Array.isReadonlyArrayEmpty(members) ||
    !members.every((member) => SchemaAST.isLiteral(member))
  )
    return Option.none();
  const kinds = Array.dedupe(
    members.map((member) =>
      Predicate.isString(member.literal)
        ? "string"
        : Predicate.isNumber(member.literal)
          ? "number"
          : Predicate.isBoolean(member.literal)
            ? "boolean"
            : undefined,
    ),
  );
  return kinds.length === 1 ? Option.fromUndefinedOr(kinds[0]) : Option.none();
};

const portable = (field: AnyCodec, ast: SchemaAST.AST): Option.Option<AnyColumnBuilder> => {
  const ids = schemaIds(ast);
  const store = (builder: AnyColumnBuilder, sqlType = builder.config.sqlType) =>
    Option.some<AnyColumnBuilder>(
      new ColumnBuilder(composeStorage(builder.schema, field), { ...builder.config, sqlType }),
    );
  const literal = Option.getOrUndefined(literalKind(ast));
  if (SchemaAST.isString(ast) || literal === "string") {
    const max = checkIds(ast).find(
      (representation) => representation.id === "effect/schema/isMaxLength",
    );
    return store(text(), max ? `varchar(${max.payload.maxLength})` : "text");
  }
  if (SchemaAST.isNumber(ast) || literal === "number") {
    const isInt =
      ids.includes("effect/schema/isInt") ||
      ids.includes("effect/schema/isInt32") ||
      (literal === "number" &&
        // SAFETY: what is not a literal here is a union of literals, checked by `literalKind`.
        (SchemaAST.isLiteral(ast) ? [ast] : (ast as SchemaAST.Union).types).every((target) =>
          // SAFETY: every member is a literal, checked by `literalKind`.
          Number.isInteger((target as SchemaAST.Literal).literal),
        ));
    return store(isInt ? integer() : real());
  }
  if (SchemaAST.isBoolean(ast) || literal === "boolean") return store(boolean());
  if (SchemaAST.isBigInt(ast)) return store(bigint());
  if (SchemaAST.isDeclaration(ast) && ids.includes("effect/schema/DateTimeUtc"))
    return store(timestamp());
  return Option.none();
};

const describe = (ast: SchemaAST.AST): string => {
  const ids = schemaIds(ast);
  return ids[0] ?? ast._tag;
};

const withAnnotation = (
  builder: AnyColumnBuilder,
  annotated: ColumnAnnotation,
): AnyColumnBuilder => {
  const typed =
    annotated.type === undefined
      ? builder
      : new ColumnBuilder(builder.schema, { ...builder.config, sqlType: annotated.type });
  return annotated.name === undefined ? typed : typed.named(annotated.name);
};

/**
 * A column from an Effect Schema field, its SQL type picked from what the
 * field encodes to:
 *
 * | Encodes to                              | Column                      |
 * | --------------------------------------- | --------------------------- |
 * | `string` (`Schema.String`, literals)    | `text`, `varchar(n)` with `isMaxLength(n)` |
 * | `number` with `isInt` (`Schema.Int`)    | `integer`                   |
 * | other `number`                          | `double precision`          |
 * | `boolean`                               | `boolean` (0/1 on SQLite)   |
 * | `bigint`                                | `bigint`                    |
 * | `DateTime.Utc` (`Schema.DateTimeUtc`)   | `timestamp with time zone`  |
 * | `Option<X>` (`Schema.OptionFromNullOr(X)`) | X's column, `.nullable()` |
 *
 * The column decodes to the field's type, so `Schema.DateTimeUtcFromString`
 * is a `text` column read as a `DateTime.Utc`. `Pg.Column.fromSchema` and
 * `Sqlite.Column.fromSchema` store more (JSON documents, bytes); anything
 * else throws, and the type is `Unsupported`. A `sqlColumn` annotation on
 * the field sets the column's name or SQL type (see `ColumnAnnotation`).
 *
 *     Column.fromSchema(Schema.String.check(Schema.isMaxLength(80))) // varchar(80)
 */
export const fromSchema: <S extends AnyCodec>(field: S) => FromSchema<S> = (field) =>
  // SAFETY: `fromSchemaWith` derives the builder of `field`, as `FromSchema<S>` types it.
  fromSchemaWith(field, Option.none(), "portable") as any;

/** `fromSchema`, trying a dialect's own rule first: for dialect packages. */
export const fromSchemaWith = (
  field: AnyCodec,
  rule: Option.Option<SchemaRule>,
  target: Target,
  key?: string,
): AnyColumnBuilder => {
  const where = key === undefined ? "" : ` for field ${jsonText(key)}`;
  if (field.ast.context?.isOptional)
    throw new DeclarationError({
      message: `Column.fromSchema${where}: an optional field has no column; make it Schema.OptionFromNullOr(...) or override it`,
    });
  let inner = field;
  let ast = SchemaAST.toEncoded(field.ast);
  let nullable = false;
  if (SchemaAST.isUnion(ast) && ast.types.some((type) => SchemaAST.isNull(type))) {
    // SAFETY: a union schema keeps its member codecs in `from.members`; reading an absent one is
    // `undefined`.
    const from = (field as { readonly from?: { readonly members?: unknown } }).from;
    const rest = Option.fromUndefinedOr(from?.members).pipe(
      // SAFETY: a union schema's `members` are its member codecs.
      Option.filter((members): members is ReadonlyArray<AnyCodec> =>
        globalThis.Array.isArray(members),
      ),
      Option.map((members) =>
        members.filter((member) => SchemaAST.toEncoded(member.ast)._tag !== "Null"),
      ),
      Option.flatMap((rest) => (rest.length === 1 ? Array.head(rest) : Option.none())),
    );
    if (Option.isNone(rest))
      throw new DeclarationError({
        message: `Column.fromSchema${where}: a field that encodes null must be Schema.OptionFromNullOr(...), or overridden`,
      });
    inner = rest.value;
    ast = SchemaAST.toEncoded(inner.ast);
    nullable = true;
  }
  const annotated: ColumnAnnotation =
    inner === field
      ? Option.getOrElse(annotation<ColumnAnnotation>(inner.ast, "sqlColumn"), () => ({}))
      : {
          ...Option.getOrUndefined(annotation<ColumnAnnotation>(inner.ast, "sqlColumn")),
          ...Option.getOrUndefined(annotation<ColumnAnnotation>(field.ast, "sqlColumn")),
        };
  const inferred = Option.getOrUndefined(
    Option.orElse(
      Option.flatMap(rule, (schemaRule) => schemaRule(inner, ast)),
      () => portable(inner, ast),
    ),
  );
  const column = inferred === undefined ? undefined : withAnnotation(inferred, annotated);
  if (column === undefined)
    throw new DeclarationError({
      message: `Column.fromSchema${where}: no ${target === "portable" ? "portable " : `${target} `}column for ${describe(ast)}; give the field an override`,
    });
  return nullable ? column.nullable() : column;
};
