/**
 * `Column.custom`, apart from `Column.ts`: extensions build their column types
 * with it, and `Column.ts` offers those types, so they can't import each other.
 */
import {
  type AnyCodec,
  type ColumnBuilder,
  custom as neutral,
} from "@thomasfosterau/effect-orm/Column";
import type { Dialect } from "@thomasfosterau/effect-orm";

/**
 * Any codec, stored with the given SQL type: `Column.custom`, as a column of
 * Postgres (see `Dialect.Of`), so its table only accepts the syntax Postgres has.
 */
export const custom = <S extends AnyCodec>(
  sqlType: string,
  schema: S,
  options?: Parameters<typeof neutral>[2],
): ColumnBuilder<Dialect.With<S, "postgres">> =>
  // SAFETY: `Dialect.With` only marks the codec as Postgres's at the type level.
  neutral(sqlType, schema as Dialect.With<S, "postgres">, options);
