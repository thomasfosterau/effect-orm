/**
 * Postgres range and multirange values: `int4range`, `int8range`,
 * `numrange`, `daterange`, `tsrange`, `tstzrange` and their multiranges
 * (Postgres 14+).
 *
 * A range is `"empty"`, or its bounds: `lower` and `upper` (`Option.none()`
 * for an unbounded side) and whether each is inclusive, written like SQL's
 * `"[)"`. A multirange is an array of ranges. Discrete ranges (`int4range`,
 * `int8range`, `daterange`) come back from Postgres in their canonical
 * `[)` form: `[1, 5]` reads as `[1, 6)`.
 *
 *     const week = Range.make("2024-01-01", "2024-01-08") // daterange [2024-01-01, 2024-01-08)
 */
import * as BigDecimal from "effect/BigDecimal";
import * as MutableHashMap from "effect/MutableHashMap";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { AnyCodec } from "@thomasfosterau/effect-orm/Column";
import { nonNull } from "@thomasfosterau/effect-orm/Expr";
import * as P from "effect/Predicate";
import { Float } from "@thomasfosterau/effect-orm/internal/float";

/** Which bounds are inclusive: `[` and `]` include, `(` and `)` exclude. */
export type Bounds = "[)" | "[]" | "(]" | "()";

/** A range's bounds. `Option.none()` is unbounded on that side. */
export interface Bounded<T> {
  readonly lower: Option.Option<T>;
  readonly upper: Option.Option<T>;
  readonly bounds: Bounds;
}

/** A range value: its bounds, or `"empty"`. */
export type Range<T> = Bounded<T> | "empty";

/** A multirange value: ordered, non-overlapping ranges. */
export type Multirange<T> = ReadonlyArray<Range<T>>;

/**
 * A range from `lower` to `upper`, by default including `lower` but not
 * `upper`. A bound is a value, or an `Option` (`Option.none()` is unbounded).
 */
export const make = <T>(
  lower: T | Option.Option<T>,
  upper: T | Option.Option<T>,
  bounds: Bounds = "[)",
): Range<T> => ({ lower: asBound(lower), upper: asBound(upper), bounds });

const asBound = <T>(bound: T | Option.Option<T>): Option.Option<T> =>
  Option.isOption(bound) ? bound : Option.some(bound);

/** The empty range. */
export const empty: Range<never> = "empty";

/** Whether a value is a range (rather than one of its elements). */
export const isRange = (u: unknown): u is Range<unknown> =>
  u === "empty" || (P.isObjectOrArray(u) && "bounds" in u && "lower" in u && "upper" in u);

// ---------------------------------------------------------------------------
// Text format
// ---------------------------------------------------------------------------

/** Read one bound at `i`: quoted (with `\` and `""` escapes) or bare. */
const readBound = (text: string, i: number, end: string): [Option.Option<string>, number] => {
  if (text[i] === end || text[i] === ",") return [Option.none(), i];
  let out = "";
  if (text[i] === '"') {
    i++;
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
      } else if (ch === '"') {
        if (text[i + 1] === '"') {
          out += '"';
          i += 2;
        } else {
          i++;
          break;
        }
      } else {
        out += ch;
        i++;
      }
    }
    return [Option.some(out), i];
  }
  while (i < text.length && text[i] !== "," && text[i] !== end) {
    if (text[i] === "\\") i++;
    out += text[i] ?? "";
    i++;
  }
  return [Option.some(out), i];
};

/** Parse the range at `i`: its bounds as text, and where it ends. */
const readRange = (text: string, i: number): [Option.Option<Range<string>>, number] => {
  if (text.startsWith("empty", i)) return [Option.some("empty"), i + 5];
  const open = text[i];
  if (open !== "[" && open !== "(") return [Option.none(), i];
  const [lower, afterLower] = readBound(text, i + 1, "");
  if (text[afterLower] !== ",") return [Option.none(), i];
  let j = afterLower + 1;
  // The closing bracket ends a bare upper bound.
  let upper: Option.Option<string>;
  if (text[j] === "]" || text[j] === ")") upper = Option.none();
  else if (text[j] === '"') [upper, j] = readBound(text, j, "");
  else {
    let k = j;
    while (k < text.length && text[k] !== "]" && text[k] !== ")") k++;
    upper = Option.some(text.slice(j, k).replaceAll("\\", ""));
    j = k;
  }
  const close = text[j];
  if (close !== "]" && close !== ")") return [Option.none(), i];
  // SAFETY: `open` is `[` or `(` and `close` is `]` or `)`, checked above, so together a `Bounds`.
  return [Option.some({ lower, upper, bounds: `${open}${close}` as Bounds }), j + 1];
};

const quote = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const formatRange = (r: Range<string>): string =>
  r === "empty"
    ? "empty"
    : `${r.bounds[0]}${Option.match(r.lower, { onNone: () => "", onSome: quote })},${Option.match(r.upper, { onNone: () => "", onSome: quote })}${r.bounds[1]}`;

const invalid = (message: string, actual: unknown) =>
  new SchemaIssue.InvalidValue({ message }, actual);

const mapRange = <A, B>(r: Range<A>, f: (a: A) => B): Range<B> =>
  r === "empty"
    ? "empty"
    : {
        lower: Option.map(r.lower, f),
        upper: Option.map(r.upper, f),
        bounds: r.bounds,
      };

// ---------------------------------------------------------------------------
// Element types
// ---------------------------------------------------------------------------

/** How a range's element is read from and written to text. */
interface ElementType<T> {
  /** The element's SQL type, for casts. */
  readonly sqlType: string;
  readonly schema: Schema.Codec<T, T, never, never>;
  readonly parse: (text: string) => Option.Option<T>;
  readonly format: (value: T) => string;
}

const element = <T>(e: ElementType<T>) => e;

/** `2024-01-01 10:00:00+05:30` (or `+05`) as a `DateTime.Utc`. */
const parseInstant = (text: string): Option.Option<DateTime.Utc> =>
  Option.map(DateTime.make(text.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")), DateTime.toUtc);

/** The element type of each built-in range type. */
interface RangeElements {
  readonly int4range: number;
  readonly int8range: bigint;
  readonly numrange: BigDecimal.BigDecimal;
  readonly daterange: string;
  readonly tsrange: string;
  readonly tstzrange: DateTime.Utc;
}

/** The element type of each built-in range. */
type ElementTypes = { readonly [R in keyof RangeElements]: ElementType<RangeElements[R]> };

const elements: ElementTypes = {
  int4range: element<number>({
    sqlType: "integer",
    schema: Schema.Int,
    parse: (s) => Option.liftPredicate(Number(s), Number.isFinite),
    format: String,
  }),
  int8range: element<bigint>({
    sqlType: "bigint",
    schema: Schema.BigInt,
    parse: (s) => Result.getSuccess(Result.try(() => BigInt(s))),
    format: String,
  }),
  numrange: element<BigDecimal.BigDecimal>({
    sqlType: "numeric",
    schema: Schema.BigDecimal,
    parse: BigDecimal.fromString,
    format: BigDecimal.format,
  }),
  daterange: element<string>({
    sqlType: "date",
    schema: Schema.String,
    parse: Option.some,
    format: (s) => s,
  }),
  tsrange: element<string>({
    sqlType: "timestamp",
    schema: Schema.String,
    parse: Option.some,
    format: (s) => s,
  }),
  tstzrange: element<DateTime.Utc>({
    sqlType: "timestamptz",
    schema: Schema.DateTimeUtc,
    parse: parseInstant,
    format: DateTime.formatIso,
  }),
};

/**
 * The element types a custom range type (`Type.range`) can have, by SQL
 * type: those of the built-in ranges, plus `double precision`.
 */
interface SubtypeElements {
  readonly integer: number;
  readonly bigint: bigint;
  readonly numeric: BigDecimal.BigDecimal;
  readonly date: string;
  readonly timestamp: string;
  readonly timestamptz: DateTime.Utc;
  readonly "double precision": number;
}

/** The element type of each subtype a range type can declare. */
type SubtypeTypes = { readonly [S in keyof SubtypeElements]: ElementType<SubtypeElements[S]> };

const subtypes: SubtypeTypes = {
  integer: elements.int4range,
  bigint: elements.int8range,
  numeric: elements.numrange,
  date: elements.daterange,
  timestamp: elements.tsrange,
  timestamptz: elements.tstzrange,
  "double precision": element<number>({
    sqlType: "double precision",
    schema: Float,
    parse: (s) =>
      s === "Infinity" || s === "-Infinity" || Number.isFinite(Number(s))
        ? Option.some(Number(s))
        : Option.none(),
    format: String,
  }),
};

/** A custom range type's element type. */
export type Subtype = keyof SubtypeElements;

/** The element of a custom range over `S`. */
export type SubtypeElement<S extends Subtype> = SubtypeElements[S];

/** A multirange type's name for a range type's, as Postgres derives it. */
export const multirangeName = (range: string): string =>
  range.includes("range") ? range.replace("range", "multirange") : `${range}_multirange`;

/** A range type's name. */
export type RangeType = keyof RangeElements;

/** The element type of a range type. */
export type ElementOf<R extends RangeType> = RangeElements[R];

/** A range codec's SQL types and codecs, for casts. @internal */
export interface RangeInfo {
  /** The range type: `int4range`, or a custom one. */
  readonly base: string;
  /** Its multirange type. */
  readonly multirangeType: string;
  /** The column's type: the range type, or its multirange. */
  readonly sqlType: string;
  /** The element's SQL type: `integer`. */
  readonly element: string;
  readonly multi: boolean;
  readonly rangeCodec: AnyCodec;
  readonly multirangeCodec: AnyCodec;
  readonly elementCodec: AnyCodec;
}

const infos = new WeakMap<object, RangeInfo>();

/** The SQL types of a range or multirange codec (through a nullable one). @internal */
export const infoOf = (schema: AnyCodec): Option.Option<RangeInfo> =>
  Option.fromUndefinedOr(infos.get(schema) ?? infos.get(nonNull(schema)));

const typeSchema = <T>(e: ElementType<T>) =>
  // SAFETY: the union decodes ranges of `T`.
  Schema.Union([
    Schema.Literal("empty"),
    Schema.Struct({
      lower: Schema.Option(e.schema),
      upper: Schema.Option(e.schema),
      bounds: Schema.Literals(["[)", "[]", "(]", "()"]),
    }),
  ]) as Schema.Codec<Range<T>, Range<T>, never, never>;

const decodeRange = <T>(e: ElementType<T>, text: string): Option.Option<Range<T>> => {
  const [parsed, end] = readRange(text, 0);
  if (Option.isNone(parsed) || end !== text.length) return Option.none();
  const r = parsed.value;
  if (r === "empty") return Option.some("empty");
  // A bound that is there must parse; an unbounded side stays unbounded.
  const bound = (side: Option.Option<string>): Option.Option<Option.Option<T>> =>
    Option.match(side, {
      onNone: () => Option.some(Option.none()),
      onSome: (s) => Option.map(e.parse(s), Option.some),
    });
  return Option.map(
    Option.all({ lower: bound(r.lower), upper: bound(r.upper) }),
    ({ lower, upper }): Range<T> => ({ lower, upper, bounds: r.bounds }),
  );
};

interface Codecs<T> {
  readonly element: Schema.Codec<T, string, never, never>;
  readonly range: Schema.Codec<Range<T>, string, never, never>;
  readonly multirange: Schema.Codec<Multirange<T>, string, never, never>;
}

const codecCache = MutableHashMap.empty<string, Codecs<any>>();

/** The codecs of the range type `name` over `e`, and its multirange's. */
const codecsOf = <T>(name: string, e: ElementType<T>, multirangeType: string): Codecs<T> => {
  const key = `${name}\u0000${e.sqlType}\u0000${multirangeType}`;
  const cached = MutableHashMap.get(codecCache, key);
  if (Option.isSome(cached)) return cached.value;
  const elementCodec = Schema.String.pipe(
    Schema.decodeTo(
      e.schema,
      SchemaTransformation.transformEffect({
        decode: (text: string) =>
          Effect.mapError(Effect.fromOption(e.parse(text)), () =>
            invalid(`Expected a ${e.sqlType}`, text),
          ),
        encode: (v: T) => Effect.succeed(e.format(v)),
      }),
    ),
  );
  const range = Schema.String.pipe(
    Schema.decodeTo(
      typeSchema(e),
      SchemaTransformation.transformEffect({
        decode: (text: string) =>
          Effect.mapError(Effect.fromOption(decodeRange(e, text)), () =>
            invalid(`Expected a ${name}`, text),
          ),
        encode: (r: Range<T>) => Effect.succeed(formatRange(mapRange(r, e.format))),
      }),
    ),
  );
  const multirange = Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(typeSchema(e)),
      SchemaTransformation.transformEffect({
        decode: (text: string) => {
          const fail = Effect.fail(invalid(`Expected a ${multirangeType}`, text));
          if (text[0] !== "{" || text[text.length - 1] !== "}") return fail;
          const out: Array<Range<T>> = [];
          let i = 1;
          while (i < text.length - 1) {
            const [r, end] = readRange(text, i);
            if (Option.isNone(r)) return fail;
            const decoded = decodeRange(e, text.slice(i, end));
            if (Option.isNone(decoded)) return fail;
            out.push(decoded.value);
            i = end;
            if (text[i] === ",") i++;
          }
          return Effect.succeed(out);
        },
        encode: (rs: Multirange<T>) =>
          Effect.succeed(`{${rs.map((r) => formatRange(mapRange(r, e.format))).join(",")}}`),
      }),
    ),
  );
  const shared = {
    base: name,
    multirangeType,
    element: e.sqlType,
    rangeCodec: range,
    multirangeCodec: multirange,
    elementCodec,
  };
  infos.set(range, { ...shared, sqlType: name, multi: false });
  infos.set(multirange, { ...shared, sqlType: multirangeType, multi: true });
  const codecs: Codecs<T> = { element: elementCodec, range, multirange };
  MutableHashMap.set(codecCache, key, codecs);
  return codecs;
};

const builtIn = <R extends RangeType>(type: R): Codecs<ElementOf<R>> =>
  codecsOf(type, elements[type], multirangeName(type));

/** The codecs of a custom range type over `subtype`. @internal */
export const customCodecs = <S extends Subtype>(
  name: string,
  subtype: S,
  multirangeType: string = multirangeName(name),
): Codecs<SubtypeElement<S>> => codecsOf(name, subtypes[subtype], multirangeType);

/**
 * An element as text, for binding (cast to its SQL type) and reading
 * (cast to text): the same format on every driver. @internal
 */
export const elementCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<ElementOf<R>, string, never, never> => builtIn(type).element;

/** The SQL type of a built-in range type's elements: `integer` for `int4range`. @internal */
export const elementSqlType = (type: RangeType): string => elements[type].sqlType;

/** The codec of a range type: Postgres's text format to a `Range`. @internal */
export const rangeCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<Range<ElementOf<R>>, string, never, never> => builtIn(type).range;

/** The codec of a multirange type: Postgres's text format to ranges. @internal */
export const multirangeCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<Multirange<ElementOf<R>>, string, never, never> => builtIn(type).multirange;
