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
 * The constructors in this module target SQLite storage classes. Another
 * dialect would ship its own constructors over the same `ColumnBuilder`.
 */
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"

/** A codec with no service requirements. */
export type AnyCodec = Schema.Codec<any, any, never, never>

/** Anything that looks like a column with decoded type `T` (used by `references`). */
export interface ColumnRef<out T> {
  readonly _tag: "Column"
  readonly table: string
  readonly name: string
  readonly codec: Schema.Codec<T, any, never, never>
}

export interface ColumnConfig {
  readonly sqlType: string
  readonly name: string | undefined
  readonly notNull: boolean
  readonly primaryKey: boolean
  readonly autoIncrement: boolean
  readonly unique: boolean
  /** Encoded once at DDL time and used as the SQL `DEFAULT`. */
  readonly defaultValue: { readonly value: unknown } | undefined
  /** A raw SQL default expression, e.g. `CURRENT_TIMESTAMP`. */
  readonly defaultSql: string | undefined
  /** Application side default, evaluated for every inserted row. */
  readonly defaultFn: (() => unknown) | undefined
  readonly references: (() => ColumnRef<unknown>) | undefined
}

export class ColumnBuilder<
  out S extends AnyCodec,
  out NotNull extends boolean = true,
  out HasDefault extends boolean = false,
  out PrimaryKey extends boolean = false
> {
  declare readonly _NotNull: NotNull
  declare readonly _HasDefault: HasDefault
  declare readonly _PrimaryKey: PrimaryKey

  constructor(readonly schema: S, readonly config: ColumnConfig) {}

  private with<N extends boolean, D extends boolean, P extends boolean>(patch: Partial<ColumnConfig>): ColumnBuilder<S, N, D, P> {
    return new ColumnBuilder(this.schema, { ...this.config, ...patch })
  }

  /** Override the database column name (defaults to the property key). */
  named(name: string): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey> {
    return this.with({ name })
  }

  /** Allow `NULL`: the column decodes to `T | null` and becomes optional on insert. */
  nullable(): ColumnBuilder<S, false, HasDefault, PrimaryKey> {
    return this.with({ notNull: false })
  }

  primaryKey(): ColumnBuilder<S, NotNull, HasDefault, true> {
    return this.with({ primaryKey: true })
  }

  /** `INTEGER PRIMARY KEY AUTOINCREMENT`; the column becomes optional on insert. */
  autoIncrement(): ColumnBuilder<S, NotNull, true, true> {
    return this.with({ primaryKey: true, autoIncrement: true })
  }

  unique(): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey> {
    return this.with({ unique: true })
  }

  /** A typed default. It is encoded with the column's schema. */
  default(value: S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey> {
    return this.with({ defaultValue: { value } })
  }

  /** A raw SQL default expression. */
  defaultSql(expression: string): ColumnBuilder<S, NotNull, true, PrimaryKey> {
    return this.with({ defaultSql: expression })
  }

  /** An application side default, evaluated per inserted row (like Drizzle's `$defaultFn`). */
  defaultFn(fn: () => S["Type"]): ColumnBuilder<S, NotNull, true, PrimaryKey> {
    return this.with({ defaultFn: fn })
  }

  /** A foreign key. The referenced column must have the same decoded type. */
  references(ref: () => ColumnRef<S["Type"]>): ColumnBuilder<S, NotNull, HasDefault, PrimaryKey> {
    return this.with({ references: ref })
  }
}

export type AnyColumnBuilder = ColumnBuilder<AnyCodec, boolean, boolean, boolean>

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
  references: undefined
})

/** Any codec, stored with the given SQL type. The escape hatch for everything else. */
export const custom = <S extends AnyCodec>(sqlType: string, schema: S): ColumnBuilder<S> =>
  new ColumnBuilder(schema, base(sqlType))

export const integer = () => custom("INTEGER", Schema.Int)
export const real = () => custom("REAL", Schema.Number)
export const text = () => custom("TEXT", Schema.String)

/** A text column restricted to a set of literals, e.g. `literals(["draft", "published"])`. */
export const literals = <const L extends ReadonlyArray<string>>(values: L) => custom("TEXT", Schema.Literals(values))

/** Stored as `0 | 1`, decoded as `boolean`. */
export const boolean = () => custom("INTEGER", Schema.BooleanFromBit)

/** Stored as epoch milliseconds, decoded as an Effect `DateTime.Utc`. */
export const timestamp = () => custom("INTEGER", Schema.DateTimeUtcFromMillis)

/** SQL default for `timestamp()` columns: the current time in epoch milliseconds. */
export const nowMillis = "(CAST(unixepoch('subsec') * 1000 AS INTEGER))"

/** Application side "now", handy with `.defaultFn(now)`. */
export const now = (): DateTime.Utc => DateTime.nowUnsafe()

/** Any schema, stored as JSON text and validated on the way in and out. */
export const json = <S extends AnyCodec>(schema: S) => custom("TEXT", Schema.fromJsonString(schema))
