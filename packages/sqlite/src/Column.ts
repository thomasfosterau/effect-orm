/**
 * Column constructors for SQLite storage classes, over the dialect-neutral
 * `ColumnBuilder` from `effect-orm`.
 */
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { type AnyCodec, custom } from "@thomasfosterau/effect-orm/Column";
import { BigIntFromInt, orBigInt, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import * as Json from "@thomasfosterau/effect-orm/Json";

export { custom };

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
export const real = () => custom("REAL", Schema.Number);
export const text = () => custom("TEXT", Schema.String);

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
export const json = <S extends AnyCodec>(schema: S) =>
  Json.column("TEXT", "json", schema, Schema.fromJsonString(schema));
