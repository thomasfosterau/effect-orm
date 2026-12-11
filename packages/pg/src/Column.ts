/**
 * Column constructors for Postgres types, over the dialect-neutral
 * `ColumnBuilder` from `@thomasfosterau/effect-orm`.
 */
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Dialect } from "@thomasfosterau/effect-orm";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { type AnyCodec, custom } from "@thomasfosterau/effect-orm/Column";
import * as Json from "@thomasfosterau/effect-orm/Json";
import { SqlInt } from "@thomasfosterau/effect-orm/Expr";
import type { DomainType, EnumType } from "./Type.ts";

export { custom };

export const integer = () => custom("integer", SqlInt);
/** An int8 a driver returns as a number (PGlite), decoded as a `bigint`. */
const BigIntFromInt = Schema.Int.pipe(
  Schema.decodeTo(
    Schema.BigInt,
    SchemaTransformation.transform({
      decode: (n: number) => BigInt(n),
      encode: (n: bigint) => Number(n),
    }),
  ),
);

/**
 * int8, decoded as a `bigint`, exact over its whole range. Drivers return it
 * as a `bigint` (`@effect/sql-pg`), a number (PGlite) or a string
 * (node-postgres); all three decode. Values are bound as a `bigint`.
 */
export const bigint = () =>
  custom("bigint", Schema.Union([Schema.BigInt, Schema.BigIntFromString, BigIntFromInt]));
export const doublePrecision = () => custom("double precision", Schema.Number);
export const text = () => custom("text", Schema.String);
export const varchar = (length: number) => custom(`varchar(${length})`, Schema.String);
export const boolean = () => custom("boolean", Schema.Boolean);
export const uuid = () => custom("uuid", Schema.String);

/** A text column restricted to a set of literals. For a real enum type, see `enumOf`. */
export const literals = <const L extends ReadonlyArray<string>>(values: L) =>
  custom("text", Schema.Literals(values));

/** `timestamptz`, decoded as an Effect `DateTime.Utc`. */
export const timestamp = () => custom("timestamptz", Schema.DateTimeUtcFromDate);

/**
 * Values are sent as JSON text, which every driver can bind (Postgres casts it
 * to `json` / `jsonb`), and read back from the parsed value Postgres drivers
 * return.
 */
const jsonCodec = <S extends AnyCodec>(schema: S): AnyCodec =>
  Schema.Unknown.pipe(
    Schema.decodeTo(
      schema,
      SchemaTransformation.transform({
        decode: (parsed: unknown) => parsed as S["Encoded"],
        encode: (value: S["Encoded"]): unknown => JSON.stringify(value),
      }),
    ),
  );

/**
 * Any schema, stored as `jsonb`. The column works with the typed functions in
 * `Json` (core) and `Pg.Json` (containment, key existence, SQL/JSON path).
 */
export const jsonb = <S extends AnyCodec>(schema: S) =>
  Json.column("jsonb", "jsonb", schema, jsonCodec(schema));

/** Any schema, stored as `json` (text, kept as written). Prefer `jsonb`. */
export const json = <S extends AnyCodec>(schema: S) =>
  Json.column("json", "json", schema, jsonCodec(schema));

/** A column of a Postgres enum type. */
export const enumOf = <const Values extends ReadonlyArray<string>>(type: EnumType<Values>) =>
  custom(
    Dialect.quoteQualified(Dialect.postgres, type.namespace, type.name),
    Schema.Literals(type.values),
    {
      dependsOn: [type],
    },
  );

/** A column of a Postgres domain, decoded with the domain's schema. */
export const domainOf = <S extends AnyCodec>(type: DomainType<S>) =>
  custom(Dialect.quoteQualified(Dialect.postgres, type.namespace, type.name), type.schema, {
    dependsOn: [type],
  });

/** SQL defaults. */
export const nowSql = "now()";
export const randomUuidSql = "gen_random_uuid()";

/** Application side "now", handy with `.defaultFn(now)`. */
export const now = (): DateTime.Utc => DateTime.nowUnsafe();
