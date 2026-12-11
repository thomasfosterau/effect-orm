/**
 * Column builders.
 *
 * A column is defined by an Effect `Schema` codec: its `Type` is what your
 * program sees, its `Encoded` side is what the driver stores. That one codec
 * drives row decoding, parameter encoding and the derived table schemas.
 *
 * Columns are NOT NULL by default (unlike Drizzle). Call `.nullable()` to opt
 * in to `null`.
 *
 * This module is dialect-neutral: `custom(sqlType, codec)` is the only
 * constructor. Dialect packages such as `@thomasfosterau/effect-orm-sqlite` ship the
 * familiar `integer()`, `text()`, `boolean()`, ... on top of it.
 */
import * as Schema from "effect/Schema";
import type { Expr } from "./Expr.ts";
import type { JsonInfo } from "./Json.ts";
import type * as Requirement from "./Requirement.ts";

/** A codec with no service requirements. */
export type AnyCodec = Schema.Codec<any, any, never, never>;

/** Anything that looks like a column with decoded type `T` (used by `references`). */
export interface ColumnRef<out T> {
  readonly _tag: "Column";
  readonly table: string;
  /** The Postgres schema of the column's table, if not the default one. */
  readonly namespace?: string | undefined;
  readonly name: string;
  readonly codec: Schema.Codec<T, any, never, never>;
}

/** What a foreign key does when the referenced row is deleted or its key updated. */
export type ReferentialAction = "cascade" | "restrict" | "no action" | "set null" | "set default";

export interface ReferenceOptions {
  readonly onDelete?: ReferentialAction | undefined;
  readonly onUpdate?: ReferentialAction | undefined;
  /** The constraint's name. Defaults to Postgres's `<table>_<column>_fkey`. */
  readonly name?: string | undefined;
}

export interface ColumnConfig {
  readonly sqlType: string;
  readonly name: string | undefined;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly autoIncrement: boolean;
  readonly unique: boolean;
  /** Encoded once at DDL time and used as the SQL `DEFAULT`. */
  readonly defaultValue: { readonly value: unknown } | undefined;
  /** A raw SQL default expression, e.g. `CURRENT_TIMESTAMP`. */
  readonly defaultSql: string | undefined;
  /** Application side default, evaluated for every inserted row. */
  readonly defaultFn: (() => unknown) | undefined;
  readonly references: (() => ColumnRef<unknown>) | undefined;
  readonly referenceOptions?: ReferenceOptions | undefined;
  /**
   * Schema objects the column's type needs, e.g. a Postgres enum type. The
   * migrator creates them before the table.
   */
  readonly dependsOn: ReadonlyArray<object>;
  /** Set for JSON columns: what the typed functions in `Json` need. */
  readonly json?: JsonInfo | undefined;
  /** Set for generated columns. */
  readonly generated?:
    | {
        readonly expression: string | Expr<unknown, any> | (() => Expr<unknown, any>);
        readonly mode: "stored" | "virtual";
      }
    | undefined;
  /**
   * Read the column as `CAST(column AS <readAs>)`. For types a driver cannot
   * parse (e.g. `tsvector` or `vector` on `@effect/sql-pg`): the codec then
   * decodes the cast's text.
   */
  readonly readAs?: string | undefined;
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

  /** Allow `NULL`: the column decodes to `T | null` and becomes optional on insert. */
  nullable(): ColumnBuilder<S, false, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({
      notNull: false,
      json: this.config.json ? { ...this.config.json, nullable: true } : undefined,
    });
  }

  primaryKey(): ColumnBuilder<S, NotNull, HasDefault, true, Generated, Ref> {
    return this.with({ primaryKey: true });
  }

  /** `INTEGER PRIMARY KEY AUTOINCREMENT`; the column becomes optional on insert. */
  autoIncrement(): ColumnBuilder<S, NotNull, true, true, Generated, Ref> {
    return this.with({ primaryKey: true, autoIncrement: true });
  }

  unique(): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey, Generated, Ref> {
    return this.with({ unique: true });
  }

  /** A typed default. It is encoded with the column's schema. */
  default(value: S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    return this.with({ defaultValue: { value } });
  }

  /** A raw SQL default expression. */
  defaultSql(expression: string): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    return this.with({ defaultSql: expression });
  }

  /** An application side default, evaluated per inserted row (like Drizzle's `$defaultFn`). */
  defaultFn(fn: () => S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey, Generated, Ref> {
    return this.with({ defaultFn: fn });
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
    return new ColumnBuilder(this.schema, {
      ...this.config,
      references: ref,
      referenceOptions: options,
    });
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
    return new ColumnBuilder(Schema.Array(this.schema) as any, {
      ...this.config,
      sqlType: `${this.config.sqlType}[]`,
      json: undefined,
    });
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

export type AnyColumnBuilder = ColumnBuilder<AnyCodec, boolean, boolean, boolean, boolean, unknown>;

const base = (sqlType: string): ColumnConfig => ({
  sqlType,
  name: undefined,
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
  new ColumnBuilder(schema, {
    ...base(sqlType),
    dependsOn: options?.dependsOn ?? [],
    readAs: options?.readAs,
    json: options?.json ? { ...options.json, nullable: false } : undefined,
  });
