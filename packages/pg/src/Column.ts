/**
 * Column constructors for Postgres types, over the dialect-neutral
 * `ColumnBuilder` from `@thomasfosterau/effect-orm`.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { Dialect, type Requirement } from "@thomasfosterau/effect-orm";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  type AnyCodec,
  type ColumnBuilder,
  custom as neutral,
} from "@thomasfosterau/effect-orm/Column";
import * as Json from "@thomasfosterau/effect-orm/Json";
import { BigIntFromInt, NumberFromBigInt, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import type { DomainType, EnumType } from "./Type.ts";

export * from "@thomasfosterau/effect-orm/Column";

/**
 * Any codec, stored with the given SQL type: `Column.custom`, as a column of
 * Postgres (see `Dialect.Of`), so its table only accepts the syntax Postgres has.
 */
export const custom = <S extends AnyCodec>(
  sqlType: string,
  schema: S,
  options?: Parameters<typeof neutral>[2],
): ColumnBuilder<Dialect.With<S, "postgres">> =>
  neutral(sqlType, schema as Dialect.With<S, "postgres">, options);

export const integer = () => custom("integer", SqlInt);

const BigIntInt8 = Schema.Union([Schema.BigInt, Schema.BigIntFromString, BigIntFromInt]);

/** int8 as a `number`, from a number, `bigint` or string; exact up to `Number.MAX_SAFE_INTEGER`. */
const NumberFromInt8 = Schema.Union([Schema.Int, NumberFromBigInt, Schema.NumberFromString]).check(
  Schema.isInt(),
);
/**
 * int8, decoded as a `bigint`, exact over its whole range. Drivers return it
 * as a `bigint` (`@effect/sql-pg`), a number (PGlite) or a string
 * (node-postgres); all three decode. Values are bound as a `bigint`.
 * `{ mode: "number" }` decodes to a `number` instead.
 */
export function bigint(options?: {
  readonly mode?: "bigint";
}): ColumnBuilder<Dialect.With<typeof BigIntInt8, "postgres">>;
export function bigint(options: {
  readonly mode: "number";
}): ColumnBuilder<Dialect.With<typeof NumberFromInt8, "postgres">>;
export function bigint(options?: { readonly mode?: "bigint" | "number" }): ColumnBuilder<AnyCodec> {
  return options?.mode === "number"
    ? custom("bigint", NumberFromInt8)
    : custom("bigint", BigIntInt8);
}

/** int2: an integer from -32768 to 32767. */
export const smallint = () =>
  custom("smallint", SqlInt.check(Schema.isBetween({ minimum: -32768, maximum: 32767 })));

/** float4. Values are rounded to single precision by Postgres. */
export const real = () => custom("real", Schema.Union([Schema.Number, Schema.NumberFromString]));

export const doublePrecision = () => custom("double precision", Schema.Number);
export const text = () => custom("text", Schema.String);

/** At most `length` characters, counted as Postgres counts them (code points). */
const isMaxChars = (length: number) =>
  Schema.makeFilter<string>(
    // oxlint-disable-next-line typescript/no-misused-spread -- Postgres counts code points too
    (s) => [...s].length <= length || `Expected at most ${length} characters`,
  );

/**
 * `varchar(length)`, or `varchar` with no limit. Values longer than `length`
 * fail to encode, before the database would reject them.
 */
export const varchar = (length?: number | { readonly length?: number | undefined }) => {
  const n = typeof length === "number" ? length : length?.length;
  return n === undefined
    ? custom("varchar", Schema.String)
    : custom(`varchar(${n})`, Schema.String.check(isMaxChars(n)));
};
export const boolean = () => custom("boolean", Schema.Boolean);
export const uuid = () => custom("uuid", Schema.String);

/** A text column restricted to a set of literals. For a real enum type, see `enumOf`. */
export const literals = <const L extends ReadonlyArray<string>>(values: L) =>
  custom("text", Schema.Literals(values));

// ---------------------------------------------------------------------------
// date
// ---------------------------------------------------------------------------

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/**
 * A `date` the driver parsed into a JS `Date`. Drivers disagree on the time
 * zone: postgres.js gives UTC midnight, node-postgres local midnight. UTC
 * midnight is read in UTC, anything else in local time.
 */
const dateText = (d: Date): string => {
  const utc =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0;
  const [y, m, day] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
    : [d.getFullYear(), d.getMonth(), d.getDate()];
  return `${pad(y, 4)}-${pad(m + 1, 2)}-${pad(day, 2)}`;
};

/** `YYYY-MM-DD`, from the text or the `Date` a driver returns. */
const DateString: Schema.Codec<string, string | Date> = Schema.Union([
  Schema.String,
  Schema.Date,
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => (typeof value === "string" ? value : dateText(value)),
      encode: (value) => value,
    }),
  ),
);

const DateTimeFromDate: Schema.Codec<DateTime.Utc, string | Date> = DateString.pipe(
  Schema.decodeTo(
    Schema.DateTimeUtc,
    SchemaTransformation.transformEffect({
      decode: (value) =>
        Option.match(DateTime.make(`${value}T00:00:00Z`), {
          onNone: () =>
            Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a date" }, value)),
          onSome: (dt) => Effect.succeed(DateTime.toUtc(dt)),
        }),
      encode: (value) => Effect.succeed(DateTime.formatIsoDateUtc(value)),
    }),
  ),
);

/**
 * A calendar `date`, with no time zone. By default it decodes to its
 * `YYYY-MM-DD` text; `{ mode: "datetime" }` decodes to a `DateTime.Utc` at
 * midnight UTC (and stores the UTC date of any `DateTime` you write).
 */
export function date(options?: {
  readonly mode?: "string";
}): ColumnBuilder<Dialect.With<typeof DateString, "postgres">>;
export function date(options: {
  readonly mode: "datetime";
}): ColumnBuilder<Dialect.With<typeof DateTimeFromDate, "postgres">>;
export function date(options?: { readonly mode?: "string" | "datetime" }): ColumnBuilder<AnyCodec> {
  return options?.mode === "datetime"
    ? custom("date", DateTimeFromDate)
    : custom("date", DateString);
}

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
export const jsonb = <S extends AnyCodec>(
  schema: S,
): ColumnBuilder<Dialect.With<Json.JsonCodec<"jsonb", S>, "postgres">> =>
  Json.column("jsonb", "jsonb", schema, jsonCodec(schema)) as any;

/** Any schema, stored as `json` (text, kept as written). Prefer `jsonb`. */
export const json = <S extends AnyCodec>(
  schema: S,
): ColumnBuilder<Dialect.With<Json.JsonCodec<"json", S>, "postgres">> =>
  Json.column("json", "json", schema, jsonCodec(schema)) as any;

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

// ---------------------------------------------------------------------------
// numeric
// ---------------------------------------------------------------------------

/** Drivers return numeric as text, to keep its precision; some give a number. */
const NumericText: Schema.Codec<string, string | number> = Schema.Union([
  Schema.String,
  Schema.Number,
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: (v) => String(v), encode: (v) => v }),
  ),
);

const BigDecimalFromNumeric: Schema.Codec<BigDecimal.BigDecimal, string | number> =
  NumericText.pipe(
    Schema.decodeTo(
      Schema.BigDecimal,
      SchemaTransformation.transformEffect({
        decode: (text) =>
          Option.match(BigDecimal.fromString(text), {
            onNone: () =>
              Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a numeric" }, text)),
            onSome: Effect.succeed,
          }),
        encode: (value) => Effect.succeed(BigDecimal.format(value)),
      }),
    ),
  );

const NumberFromNumeric: Schema.Codec<number, string | number> = NumericText.pipe(
  Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString),
);

interface NumericOptions {
  /** Total number of significant digits. */
  readonly precision?: number | undefined;
  /** Digits after the decimal point. Needs `precision`. */
  readonly scale?: number | undefined;
}

const numericType = (options: NumericOptions | undefined) =>
  options?.precision === undefined
    ? "numeric"
    : options.scale === undefined
      ? `numeric(${options.precision})`
      : `numeric(${options.precision},${options.scale})`;

/**
 * Exact `numeric`, decoded as an Effect `BigDecimal` by default. `{ mode:
 * "number" }` decodes to a `number` (and loses precision past 15 or so
 * digits); `{ mode: "string" }` keeps the text Postgres returns.
 */
export function numeric(
  options?: NumericOptions & { readonly mode?: "bigdecimal" },
): ColumnBuilder<Dialect.With<typeof BigDecimalFromNumeric, "postgres">>;
export function numeric(
  options: NumericOptions & { readonly mode: "number" },
): ColumnBuilder<Dialect.With<typeof NumberFromNumeric, "postgres">>;
export function numeric(
  options: NumericOptions & { readonly mode: "string" },
): ColumnBuilder<Dialect.With<typeof NumericText, "postgres">>;
export function numeric(
  options?: NumericOptions & { readonly mode?: "bigdecimal" | "number" | "string" },
): ColumnBuilder<AnyCodec> {
  const type = numericType(options);
  switch (options?.mode) {
    case "number":
      return custom(type, NumberFromNumeric);
    case "string":
      return custom(type, NumericText);
    default:
      return custom(type, BigDecimalFromNumeric);
  }
}

// ---------------------------------------------------------------------------
// bytea, tsvector, vector
// ---------------------------------------------------------------------------

const hexBytes = (text: string): Option.Option<Uint8Array> => {
  if (!/^\\x([0-9a-fA-F]{2})*$/.test(text)) return Option.none();
  const out = new Uint8Array((text.length - 2) / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = Number.parseInt(text.slice(2 + i * 2, 4 + i * 2), 16);
  return Option.some(out);
};

/**
 * Bytes, from the `Uint8Array` (or Node `Buffer`) drivers return, or the
 * `\x...` hex text of a driver that does not parse bytea.
 */
const BytesFromBytea: Schema.Codec<Uint8Array, Uint8Array | string> = Schema.Union([
  Schema.Uint8Array,
  Schema.String,
]).pipe(
  Schema.decodeTo(
    Schema.Uint8Array,
    SchemaTransformation.transformEffect({
      decode: (value) =>
        typeof value === "string"
          ? Option.match(hexBytes(value), {
              onNone: () =>
                Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected bytea hex" }, value)),
              onSome: Effect.succeed,
            })
          : // A plain Uint8Array over the same memory, not a Buffer.
            Effect.succeed(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
      encode: (value) => Effect.succeed(value),
    }),
  ),
);

/** Binary data, decoded as a `Uint8Array`. */
export const bytea = () => custom("bytea", BytesFromBytea);

/**
 * A full-text search document, as the text Postgres prints it. Usually
 * filled by `to_tsvector(...)` rather than written by the application.
 */
export const tsvector = () => custom("tsvector", Schema.String, { readAs: "text" });

/**
 * A text search configuration's name (`english`), for a row that stores the
 * configuration its `tsvector` was built with.
 */
export const regconfig = () => custom("regconfig", Schema.String, { readAs: "text" });

/** pgvector's text form, `[1,2,3]`. */
const vectorCodec = (dimensions: number): Schema.Codec<ReadonlyArray<number>, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(Schema.Finite).check(
        Schema.makeFilter(
          (v) => v.length === dimensions || `Expected a vector of ${dimensions} dimensions`,
        ),
      ),
      SchemaTransformation.transformEffect<ReadonlyArray<number>, string>({
        decode: (text) => {
          const values = text
            .replace(/^\[|\]$/g, "")
            .split(",")
            .map(Number);
          return text.startsWith("[") && values.every(Number.isFinite)
            ? Effect.succeed(values)
            : Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a vector" }, text));
        },
        encode: (values) => Effect.succeed(`[${values.join(",")}]`),
      }),
    ),
  );

/**
 * A pgvector `vector(dimensions)`, decoded as an array of numbers. The
 * `vector` extension must exist: pass it as `extension`, and the migrator
 * creates it before the table. An `Extension` is then also required of the
 * database the table is declared in (see `Requirement`).
 *
 *     embedding: Column.vector({ dimensions: 1536, extension: Extensions.vector })
 */
export const vector = <E extends object = never>(options: {
  readonly dimensions: number;
  readonly extension?: E | undefined;
}): ColumnBuilder<
  Dialect.With<
    Requirement.With<Schema.Codec<ReadonlyArray<number>, string>, Requirement.ProvidedBy<E>>,
    "postgres"
  >
> =>
  custom(`vector(${options.dimensions})`, vectorCodec(options.dimensions), {
    dependsOn: options.extension ? [options.extension] : [],
    readAs: "text",
  }) as any;

/** SQL defaults. */
export const nowSql = "now()";
export const randomUuidSql = "gen_random_uuid()";

/** Application side "now", handy with `.defaultFn(now)`. */
export const now = (): DateTime.Utc => DateTime.nowUnsafe();
