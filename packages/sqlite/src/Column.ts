/**
 * Column constructors for SQLite storage classes, over the dialect-neutral
 * `ColumnBuilder` from `effect-orm`.
 */
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Core from "@thomasfosterau/effect-orm/Column";
import {
  type AnyCodec,
  type ColumnBuilder,
  custom as neutral,
} from "@thomasfosterau/effect-orm/Column";
import type * as Dialect from "@thomasfosterau/effect-orm/Dialect";
import { BigIntFromInt, orBigInt, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import * as Json from "@thomasfosterau/effect-orm/Json";
import * as Geopoly from "./Geopoly.ts";
import * as SqliteVec from "./SqliteVec.ts";
import * as SchemaAST from "effect/SchemaAST";
import { Float } from "@thomasfosterau/effect-orm/internal/float";

export * from "@thomasfosterau/effect-orm/Column";

/** A core column, as a column of SQLite. */
const ofSqlite = <S extends AnyCodec>(builder: ColumnBuilder<S>) =>
  // SAFETY: `Dialect.With` only marks the codec as SQLite's at the type level.
  builder as ColumnBuilder<Dialect.With<S, "sqlite">>;

/** `varchar(length)`: `TEXT` affinity, the length checked when a value is encoded. */
export const varchar = (length?: number) => ofSqlite(Core.varchar(length));
/** A calendar date as its `YYYY-MM-DD` text. */
export const date = () => ofSqlite(Core.date());
/** A decimal as its text, stored with `NUMERIC` affinity (an integer or a double). */
export const numeric = (precision?: number, scale?: number) =>
  ofSqlite(Core.numeric(precision, scale));

/**
 * Any codec, stored with the given SQL type: `Column.custom`, as a column of
 * SQLite (see `Dialect.Of`), so its table only accepts the syntax SQLite has.
 */
export const custom = <S extends AnyCodec>(
  sqlType: string,
  schema: S,
  options?: Parameters<typeof neutral>[2],
): ColumnBuilder<Dialect.With<S, "sqlite">> =>
  // SAFETY: `Dialect.With` only marks the codec as SQLite's at the type level.
  neutral(sqlType, schema as Dialect.With<S, "sqlite">, options);

/**
 * Decoded as a `number`. Under `SqlClient.SafeIntegers` the driver returns
 * a `bigint`; that decodes too (exact up to `Number.MAX_SAFE_INTEGER`).
 */
export const integer = () => custom("INTEGER", SqlInt);
/**
 * An `INTEGER` decoded as a `bigint`, like Postgres `bigint()`. Values are
 * bound as a `bigint`. Reads past `Number.MAX_SAFE_INTEGER` need
 * `SqlClient.SafeIntegers` on, since otherwise the driver reads a number.
 */
export const bigint = () => custom("INTEGER", Schema.Union([Schema.BigInt, BigIntFromInt]));
export const real = () => custom("REAL", Float);
export const text = () => custom("TEXT", Schema.String);
/** `BLOB`: bytes, as a `Uint8Array`. */
export const blob = () => custom("BLOB", Schema.Uint8Array);

/** A text column restricted to a set of literals, e.g. `literals(["draft", "published"])`. */
export const literals = <const L extends ReadonlyArray<string>>(values: L) =>
  custom("TEXT", Schema.Literals(values));

/** Stored as `0 | 1`, decoded as `boolean`. */
export const boolean = () => custom("INTEGER", orBigInt(Schema.BooleanFromBit));

/** Stored as epoch milliseconds, decoded as an Effect `DateTime.Utc`. */
export const timestamp = () => custom("INTEGER", orBigInt(Schema.DateTimeUtcFromMillis));

/** SQL default for `timestamp()` columns: the current time in epoch milliseconds. */
export const nowMillis = "(CAST(unixepoch('subsec') * 1000 AS INTEGER))";

/** Application side "now", handy with `.defaultFn(now)`. */
export const now = (): DateTime.Utc => DateTime.nowUnsafe();

/**
 * Any schema, stored as JSON text and validated on the way in and out. The
 * column works with the typed functions in `Json` (core) and `Sqlite.Json`.
 */
export const json = <S extends AnyCodec>(
  schema: S,
): ColumnBuilder<Dialect.With<Json.JsonCodec<"json", S>, "sqlite">> =>
  // SAFETY: the JSON column decodes `S`, stored as JSON text, and is SQLite's, as the builder's
  // type states.
  Json.column("TEXT", "json", schema, Schema.fromJsonString(schema)) as any;

/**
 * A sqlite-vec vector of `dimensions` float32s, decoded as
 * `ReadonlyArray<number>` (`SqliteVec.float32`). It requires
 * `SqliteVec.extension` of the database its table is declared in. Use it in
 * a `SqliteVec.table` (a `vec0` index) or an ordinary table (a BLOB).
 */
export const vector = (dimensions: number): ReturnType<typeof SqliteVec.float32> =>
  SqliteVec.float32(dimensions);
/** A sqlite-vec vector of `dimensions` int8s (`SqliteVec.int8`). Requires `SqliteVec.extension`. */
export const int8Vector = (dimensions: number): ReturnType<typeof SqliteVec.int8> =>
  SqliteVec.int8(dimensions);
/** A sqlite-vec vector of `dimensions` bits, as bytes (`SqliteVec.bit`). Requires `SqliteVec.extension`. */
export const bitVector = (dimensions: number): ReturnType<typeof SqliteVec.bit> =>
  SqliteVec.bit(dimensions);
/** A Geopoly polygon, stored as JSON text (`Geopoly.polygon`). Requires `Geopoly.extension`. */
export const polygon = (): ReturnType<typeof Geopoly.polygon> => Geopoly.polygon();

// ---------------------------------------------------------------------------
// Columns from Effect Schemas
// ---------------------------------------------------------------------------

const isJson = (ast: SchemaAST.AST): boolean =>
  SchemaAST.isObjects(ast) ||
  SchemaAST.isArrays(ast) ||
  (SchemaAST.isUnion(ast) &&
    ast.types.every((t) => SchemaAST.isObjects(t) || SchemaAST.isArrays(t)));

/**
 * What SQLite stores beyond the portable columns: a `Uint8Array` as a
 * `BLOB`, and arrays, structs and classes as JSON text (encoded with
 * `Schema.toCodecJson`). A `Date` has no column: override it.
 */
export const schemaRule: Core.SchemaRule = (field, ast) => {
  const ids = Core.schemaIds(ast);
  if (SchemaAST.isDeclaration(ast) && ids.includes("effect/schema/Uint8Array"))
    // SAFETY: widens `Uint8Array`'s schema to the untyped codec `composeStorage` takes.
    return Option.some(custom("BLOB", Core.composeStorage(Schema.Uint8Array as AnyCodec, field)));
  if (isJson(ast)) {
    // SAFETY: `toCodecJson` keeps the field's decoded type and encodes it to JSON.
    return Option.some(json(Schema.toCodecJson(field) as AnyCodec));
  }
  return Option.none();
};

/** `Column.fromSchema`, for SQLite: also stores bytes and JSON documents (see `schemaRule`). */
export const fromSchema: <S extends AnyCodec>(field: S) => Core.FromSchema<S, "sqlite"> = (field) =>
  // SAFETY: `fromSchemaWith` derives the builder of `field`, as `FromSchema<S, "sqlite">` types it.
  Core.fromSchemaWith(field, Option.some(schemaRule), "sqlite") as any;
