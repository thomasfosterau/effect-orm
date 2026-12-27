/**
 * The columns extensions build their tables from, apart from `Column.ts`,
 * which offers the extensions' own types, so they can't import each other.
 */
import {
  type AnyCodec,
  type ColumnBuilder,
  custom as neutral,
} from "@thomasfosterau/effect-orm/Column";
import type { Dialect } from "@thomasfosterau/effect-orm";
import { SqlInt } from "@thomasfosterau/effect-orm/Expr";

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
