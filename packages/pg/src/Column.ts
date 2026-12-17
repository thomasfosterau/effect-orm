/**
 * Column constructors for Postgres types, over the dialect-neutral
 * `ColumnBuilder` from `@thomasfosterau/effect-orm`.
 */
import type * as Composite from "./Composite.ts";
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import { Dialect, type Requirement } from "@thomasfosterau/effect-orm";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  type AnyCodec,
  type ColumnBuilder,
  custom as neutral,
} from "@thomasfosterau/effect-orm/Column";
import * as Core from "@thomasfosterau/effect-orm/Column";
import * as Json from "@thomasfosterau/effect-orm/Json";
import { BigIntFromInt, NumberFromBigInt, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import type { DomainType, EnumType, RangeType } from "./Type.ts";
import type * as Extension from "./Extension.ts";
import * as Extensions from "./Extensions.ts";
import * as Pgvector from "./Pgvector.ts";
import * as Geometric from "./Geometric.ts";
import * as Interval from "./Interval.ts";
import * as Postgis from "./Postgis.ts";
import * as Range from "./Range.ts";
import * as Roaringbitmap from "./Roaringbitmap.ts";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import { Float, FloatOrText } from "@thomasfosterau/effect-orm/internal/float";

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
const NumberFromInt8 = Schema.Union([Schema.Int, NumberFromBigInt, Schema.FiniteFromString]).check(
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
export const real = () => custom("real", FloatOrText);

export const doublePrecision = () => custom("double precision", Float);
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
export const varchar = (length?: number | { readonly length?: number }) => {
  const n = P.isNumber(length) ? length : length?.length;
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
      decode: (value) => (P.isString(value) ? value : dateText(value)),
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

/**
 * A `Date` from the driver, or ISO 8601 text: Postgres renders timestamps
 * as text inside JSON (`Json.object`, `Relation.json`) and node-postgres
 * returns text when its type parsers are off.
 */
const Timestamptz = Schema.Union([Schema.DateTimeUtcFromDate, Schema.DateTimeUtcFromString]);

/** `timestamptz`, decoded as an Effect `DateTime.Utc`. */
export const timestamp = () => custom("timestamptz", Timestamptz);

// ---------------------------------------------------------------------------
// Ranges and multiranges
// ---------------------------------------------------------------------------

// Read as text: drivers disagree (PGlite returns text, @effect/sql-pg its own objects).
const range = <R extends Range.RangeType>(type: R) =>
  custom(type, Range.rangeCodec(type), { readAs: "text" });
const multirange = <R extends Range.RangeType>(type: R) =>
  custom(type.replace("range", "multirange"), Range.multirangeCodec(type), { readAs: "text" });

/** `int4range`: a range of integers, as a `Range<number>` (see `Range`). */
export const int4range = () => range("int4range");
/** `int8range`: a range of bigints, as a `Range<bigint>`. */
export const int8range = () => range("int8range");
/** `numrange`: a range of numerics, as a `Range<BigDecimal>`. */
export const numrange = () => range("numrange");
/** `daterange`: a range of dates, as a `Range<string>` of `YYYY-MM-DD`. */
export const daterange = () => range("daterange");
/** `tsrange`: a range of timestamps without time zone, as a `Range<string>`. */
export const tsrange = () => range("tsrange");
/** `tstzrange`: a range of instants, as a `Range<DateTime.Utc>`. */
export const tstzrange = () => range("tstzrange");
/** `int4multirange` (Postgres 14+): ranges of integers, as a `Multirange<number>`. */
export const int4multirange = () => multirange("int4range");
/** `int8multirange` (Postgres 14+). */
export const int8multirange = () => multirange("int8range");
/** `nummultirange` (Postgres 14+). */
export const nummultirange = () => multirange("numrange");
/** `datemultirange` (Postgres 14+). */
export const datemultirange = () => multirange("daterange");
/** `tsmultirange` (Postgres 14+). */
export const tsmultirange = () => multirange("tsrange");
/** `tstzmultirange` (Postgres 14+). */
export const tstzmultirange = () => multirange("tstzrange");
// Time, text, network, money, bit strings, XML and geometry
// ---------------------------------------------------------------------------

// These are read as text: drivers disagree on them (or don't parse them).
const asText = <S extends AnyCodec>(sqlType: string, schema: S) =>
  custom(sqlType, schema, { readAs: "text" });

const withLength = (type: string, length: number | undefined) =>
  length === undefined ? type : `${type}(${length})`;

/**
 * `interval`, as an `Interval` (months, days and microseconds kept apart, as
 * Postgres does). `{ mode: "duration" }` decodes to an Effect `Duration`
 * instead, counting a day as 24 hours; an interval with months fails to
 * decode then. Read in Postgres's default `IntervalStyle`, written as ISO 8601.
 */
export function interval(options?: {
  readonly mode?: "interval";
}): ColumnBuilder<Dialect.With<typeof Interval.IntervalFromText, "postgres">>;
export function interval(options: {
  readonly mode: "duration";
}): ColumnBuilder<Dialect.With<typeof Interval.DurationFromText, "postgres">>;
export function interval(options?: {
  readonly mode?: "interval" | "duration";
}): ColumnBuilder<AnyCodec> {
  return options?.mode === "duration"
    ? asText("interval", Interval.DurationFromText)
    : asText("interval", Interval.IntervalFromText);
}

/** `time` (without time zone), as its `HH:MM:SS[.ffffff]` text. */
export const time = (options?: { readonly precision?: number }) =>
  asText(withLength("time", options?.precision), Schema.String);
/** `timetz`, as its text: `HH:MM:SS[.ffffff]+HH`. */
export const timetz = (options?: { readonly precision?: number }) =>
  asText(withLength("timetz", options?.precision), Schema.String);
/**
 * `timestamp` without time zone, as its `YYYY-MM-DD HH:MM:SS[.ffffff]` text:
 * a wall-clock time, not an instant. (`Column.timestamp` is `timestamptz`.)
 */
export const localTimestamp = (options?: { readonly precision?: number }) =>
  asText(withLength("timestamp", options?.precision), Schema.String);

/** `char(length)` (`bpchar`): fixed length, padded with spaces, which reading drops. */
export const char = (options?: { readonly length?: number }) =>
  asText(withLength("char", options?.length ?? 1), Schema.String);

/** `inet`: an IPv4 or IPv6 host address, with an optional netmask, as text. */
export const inet = () => asText("inet", Schema.String);
/** `cidr`: an IPv4 or IPv6 network, as text. */
export const cidr = () => asText("cidr", Schema.String);
/** `macaddr`, as text. */
export const macaddr = () => asText("macaddr", Schema.String);
/** `macaddr8`, as text. */
export const macaddr8 = () => asText("macaddr8", Schema.String);

/** `money`, as a `BigDecimal` (read as `numeric`, whatever the locale's format). */
export const money = () => custom("money", BigDecimalFromNumeric, { readAs: "numeric" });

/** `bit(length)`: a fixed-length bit string, as text of `0`s and `1`s. */
export const bit = (options?: { readonly length?: number }) =>
  asText(withLength("bit", options?.length ?? 1), Schema.String);
/** `varbit(length)`: a bit string of up to `length` bits, as text of `0`s and `1`s. */
export const varbit = (options?: { readonly length?: number }) =>
  asText(withLength("varbit", options?.length), Schema.String);

/** `xml`, as text. */
export const xml = () => asText("xml", Schema.String);

/** `point`, as `{ x, y }`. */
export const point = () => asText("point", Geometric.PointFromText);
/** `line`, as `{ a, b, c }` (`a·x + b·y + c = 0`). */
export const line = () => asText("line", Geometric.LineFromText);
/** `lseg`, as `{ start, end }`. */
export const lseg = () => asText("lseg", Geometric.LsegFromText);
/** `box`, as `{ high, low }` corners. */
export const box = () => asText("box", Geometric.BoxFromText);
/** `path`, as `{ points, closed }`. */
export const path = () => asText("path", Geometric.PathFromText);
/** `polygon`, as `{ points }`. */
export const polygon = () => asText("polygon", Geometric.PolygonFromText);
/** `circle`, as `{ center, radius }`. */
export const circle = () => asText("circle", Geometric.CircleFromText);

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

/**
 * A column of a composite type (`Composite.make`), decoded field by field.
 * Read as text: the row's text form is the same on every driver.
 */
export const compositeOf = <F extends Composite.Fields>(type: Composite.Composite<F>) =>
  custom(Dialect.quoteQualified(Dialect.postgres, type.namespace, type.name), type.codec, {
    dependsOn: [type],
    readAs: "text",
  });

/** A column of a Postgres domain, decoded with the domain's schema. */
export const domainOf = <S extends AnyCodec>(type: DomainType<S>) =>
  custom(Dialect.quoteQualified(Dialect.postgres, type.namespace, type.name), type.schema, {
    dependsOn: [type],
  });

const customRange = <S extends Range.Subtype>(type: RangeType<S>) => {
  const name = Dialect.quoteQualified(Dialect.postgres, type.namespace, type.name);
  const multi = Dialect.quoteQualified(Dialect.postgres, type.namespace, type.multirangeName);
  return { name, multi, codecs: Range.customCodecs(name, type.subtype, multi) };
};

/** A column of a custom range type (`Type.range`), decoded to a `Range`. */
export const rangeOf = <S extends Range.Subtype>(type: RangeType<S>) => {
  const r = customRange(type);
  return custom(r.name, r.codecs.range, { readAs: "text", dependsOn: [type] });
};

/** A column of a custom range type's multirange, decoded to an array of `Range`s. */
export const multirangeOf = <S extends Range.Subtype>(type: RangeType<S>) => {
  const r = customRange(type);
  return custom(r.multi, r.codecs.multirange, { readAs: "text", dependsOn: [type] });
};

// ---------------------------------------------------------------------------
// numeric
// ---------------------------------------------------------------------------

/** Drivers return numeric as text, to keep its precision; some give a number. */
const NumericText: Schema.Codec<string, string | number> = Schema.Union([
  Schema.String,
  Float,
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
// bytea, tsvector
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
        P.isString(value)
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

// ---------------------------------------------------------------------------
// Types from extensions. Each column requires its extension of the database
// its table is declared in, and the migrator creates the extension first.
// ---------------------------------------------------------------------------

/**
 * A pgvector `vector(dimensions)`, decoded as an array of numbers. Requires
 * `Pgvector.extension`; pass `extension` to depend on a moved one
 * (`Pgvector.extension.with({ schema: "extensions" })`).
 *
 *     embedding: Column.vector({ dimensions: 1536 })
 */
export const vector = (options: {
  readonly dimensions: number;
  readonly extension?: Extension.Extension<"vector"> | undefined;
}): ColumnBuilder<
  Dialect.With<Requirement.With<Schema.Codec<ReadonlyArray<number>, string>, "vector">, "postgres">
> =>
  (options.extension ?? Pgvector.extension).type(
    `vector(${options.dimensions})`,
    Pgvector.codec(options.dimensions),
    { readAs: "text" },
  );

/**
 * A pgvector `halfvec(dimensions)`: half-precision floats, half the size of
 * `vector` (see `Pgvector.halfvec`). Requires `Pgvector.extension`.
 */
export const halfvec = (dimensions: number): ReturnType<typeof Pgvector.halfvec> =>
  Pgvector.halfvec(dimensions);

/**
 * A pgvector `sparsevec(dimensions)`, decoded as `{ dimensions, values }`
 * (see `Pgvector.sparsevec`). Requires `Pgvector.extension`.
 */
export const sparsevec = (dimensions: number): ReturnType<typeof Pgvector.sparsevec> =>
  Pgvector.sparsevec(dimensions);

/**
 * A compressed bitmap of 32-bit integers, decoded as an array (see
 * `Roaringbitmap`). Requires `Roaringbitmap.extension`.
 */
export const roaringbitmap = (): ReturnType<typeof Roaringbitmap.roaringbitmap> =>
  Roaringbitmap.roaringbitmap();

/** A PostGIS `geometry` column (see `Postgis.geometry`). Requires `Postgis.extension`. */
export const geometry: typeof Postgis.geometry = Postgis.geometry;

/**
 * A PostGIS `geometry(Point, srid)` column, decoded as `{ x, y }` (see
 * `Postgis.point`). Requires `Postgis.extension`. Not Postgres's own `point`.
 */
export const geometryPoint: typeof Postgis.point = Postgis.point;

/** `citext`: case-insensitive text. Requires `Extensions.citext`. */
export const citext = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof Schema.String, "citext">, "postgres">
> => Extensions.citext.type("citext", Schema.String);

const unquote = (text: string) => text.replace(/\\(.)/g, "$1");
const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
const hstorePair = /"((?:[^"\\]|\\.)*)"\s*=>\s*(?:NULL|"((?:[^"\\]|\\.)*)")/g;

/** `hstore`'s text form, `"a"=>"1", "b"=>NULL`. */
const HstoreFromText: Schema.Codec<
  Readonly<Record<string, Option.Option<string>>>,
  string
> = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.Option(Schema.String)),
    SchemaTransformation.transform({
      decode: (text) =>
        R.fromEntries(
          [...text.matchAll(hstorePair)].map((m) => [
            unquote(m[1]!),
            Option.map(Option.fromUndefinedOr(m[2]), unquote),
          ]),
        ),
      encode: (map) =>
        R.toEntries(map)
          .map(
            ([k, v]) => `${quote(k)}=>${Option.match(v, { onNone: () => "NULL", onSome: quote })}`,
          )
          .join(", "),
    }),
  ),
);

/** `hstore`: string keys to string values (`Option.none()` for NULL). Requires `Extensions.hstore`. */
export const hstore = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof HstoreFromText, "hstore">, "postgres">
> => Extensions.hstore.type("hstore", HstoreFromText, { readAs: "text" });

/** `ltree`: a label path such as `a.b.c`. Requires `Extensions.ltree`. */
export const ltree = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof Schema.String, "ltree">, "postgres">
> => Extensions.ltree.type("ltree", Schema.String, { readAs: "text" });

/** `cube`, in its text form such as `(1, 2),(3, 4)`. Requires `Extensions.cube`. */
export const cube = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof Schema.String, "cube">, "postgres">
> => Extensions.cube.type("cube", Schema.String, { readAs: "text" });

/** `seg`, in its text form such as `1.5 .. 2`. Requires `Extensions.seg`. */
export const seg = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof Schema.String, "seg">, "postgres">
> => Extensions.seg.type("seg", Schema.String, { readAs: "text" });

/** The types of the `isn` extension. */
export type IsnType = "ean13" | "isbn13" | "ismn13" | "issn13" | "isbn" | "ismn" | "issn" | "upc";

/**
 * An international standard number (`isbn13`, `ean13`, `upc`...), in its
 * hyphenated text form. Requires `Extensions.isn`.
 */
export const isn = (
  type: IsnType,
): ColumnBuilder<Dialect.With<Requirement.With<typeof Schema.String, "isn">, "postgres">> =>
  Extensions.isn.type(type, Schema.String, { readAs: "text" });

/** `lo`: a large object's OID, for the `lo_manage` trigger. Requires `Extensions.lo`. */
export const lo = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof SqlInt, "lo">, "postgres">
> => Extensions.lo.type("lo", SqlInt);

/** SQL defaults. */
export const nowSql = "now()";
export const randomUuidSql = "gen_random_uuid()";

/** Application side "now", handy with `.defaultFn(now)`. */
export const now = (): DateTime.Utc => DateTime.nowUnsafe();

// ---------------------------------------------------------------------------
// Columns from Effect Schemas
// ---------------------------------------------------------------------------

const isJson = (ast: SchemaAST.AST): boolean =>
  SchemaAST.isObjects(ast) ||
  SchemaAST.isArrays(ast) ||
  (SchemaAST.isUnion(ast) &&
    ast.types.every((t) => SchemaAST.isObjects(t) || SchemaAST.isArrays(t)));

/**
 * What Postgres stores beyond the portable columns: a UUID string
 * (`isUUID`) as `uuid`, a `Date` as `timestamptz`, a `Uint8Array` as
 * `bytea`, and arrays, structs and classes as `jsonb` (encoded with
 * `Schema.toCodecJson`).
 */
export const schemaRule: Core.SchemaRule = (field, ast) => {
  const ids = Core.schemaIds(ast);
  if (SchemaAST.isString(ast) && ids.includes("effect/schema/isUUID"))
    return custom("uuid", Core.composeStorage(Schema.String, field));
  if (SchemaAST.isDeclaration(ast) && ids.includes("effect/schema/Date"))
    return custom("timestamptz", Core.composeStorage(Schema.Date, field));
  if (SchemaAST.isDeclaration(ast) && ids.includes("effect/schema/Uint8Array"))
    return custom("bytea", Core.composeStorage(BytesFromBytea, field));
  if (isJson(ast)) return jsonb(Schema.toCodecJson(field) as AnyCodec);
  return undefined;
};

/**
 * `Column.fromSchema`, for Postgres: also stores UUIDs, `Date`s, bytes and
 * JSON documents (see `schemaRule`).
 */
export const fromSchema: <S extends AnyCodec>(field: S) => Core.FromSchema<S, "postgres"> = (
  field,
) => Core.fromSchemaWith(field, schemaRule, "postgres") as any;
