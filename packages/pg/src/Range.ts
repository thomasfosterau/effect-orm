/**
 * Postgres range and multirange values: `int4range`, `int8range`,
 * `numrange`, `daterange`, `tsrange`, `tstzrange` and their multiranges
 * (Postgres 14+).
 *
 * A range is `"empty"`, or its bounds: `lower` and `upper` (`null` for an
 * unbounded side) and whether each is inclusive, written like SQL's
 * `"[)"`. A multirange is an array of ranges. Discrete ranges (`int4range`,
 * `int8range`, `daterange`) come back from Postgres in their canonical
 * `[)` form: `[1, 5]` reads as `[1, 6)`.
 *
 *     const week = Range.make("2024-01-01", "2024-01-08") // daterange [2024-01-01, 2024-01-08)
 */
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { AnyCodec } from "@thomasfosterau/effect-orm/Column";

/** Which bounds are inclusive: `[` and `]` include, `(` and `)` exclude. */
export type Bounds = "[)" | "[]" | "(]" | "()";

/** A range's bounds. `null` is unbounded on that side. */
export interface Bounded<T> {
  readonly lower: T | null;
  readonly upper: T | null;
  readonly bounds: Bounds;
}

/** A range value: its bounds, or `"empty"`. */
export type Range<T> = Bounded<T> | "empty";

/** A multirange value: ordered, non-overlapping ranges. */
export type Multirange<T> = ReadonlyArray<Range<T>>;

/** A range from `lower` to `upper`, by default including `lower` but not `upper`. */
export const make = <T>(lower: T | null, upper: T | null, bounds: Bounds = "[)"): Range<T> => ({
  lower,
  upper,
  bounds,
});

/** The empty range. */
export const empty: Range<never> = "empty";

/** Whether a value is a range (rather than one of its elements). */
export const isRange = (u: unknown): u is Range<unknown> =>
  u === "empty" ||
  (typeof u === "object" && u !== null && "bounds" in u && "lower" in u && "upper" in u);

// ---------------------------------------------------------------------------
// Text format
// ---------------------------------------------------------------------------

/** Read one bound at `i`: quoted (with `\` and `""` escapes) or bare. */
const readBound = (text: string, i: number, end: string): [string | null, number] => {
  if (text[i] === end || text[i] === ",") return [null, i];
  let out = "";
  if (text[i] === '"') {
    i++;
    while (i < text.length) {
      const ch = text[i]!;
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
    return [out, i];
  }
  while (i < text.length && text[i] !== "," && text[i] !== end) {
    if (text[i] === "\\") i++;
    out += text[i] ?? "";
    i++;
  }
  return [out, i];
};

/** Parse the range at `i`: its bounds as text, and where it ends. */
const readRange = (text: string, i: number): [Range<string> | undefined, number] => {
  if (text.startsWith("empty", i)) return ["empty", i + 5];
  const open = text[i];
  if (open !== "[" && open !== "(") return [undefined, i];
  const [lower, afterLower] = readBound(text, i + 1, "");
  if (text[afterLower] !== ",") return [undefined, i];
  let j = afterLower + 1;
  // The closing bracket ends a bare upper bound.
  let upper: string | null;
  if (text[j] === "]" || text[j] === ")") upper = null;
  else if (text[j] === '"') [upper, j] = readBound(text, j, "");
  else {
    let k = j;
    while (k < text.length && text[k] !== "]" && text[k] !== ")") k++;
    upper = text.slice(j, k).replaceAll("\\", "");
    j = k;
  }
  const close = text[j];
  if (close !== "]" && close !== ")") return [undefined, i];
  return [{ lower, upper, bounds: `${open}${close}` as Bounds }, j + 1];
};

const quote = (s: string) => `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const formatRange = (r: Range<string>): string =>
  r === "empty"
    ? "empty"
    : `${r.bounds[0]}${r.lower === null ? "" : quote(r.lower)},${r.upper === null ? "" : quote(r.upper)}${r.bounds[1]}`;

const invalid = (message: string, actual: unknown) =>
  new SchemaIssue.InvalidValue({ message }, actual);

const mapRange = <A, B>(r: Range<A>, f: (a: A) => B): Range<B> =>
  r === "empty"
    ? "empty"
    : {
        lower: r.lower === null ? null : f(r.lower),
        upper: r.upper === null ? null : f(r.upper),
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
  readonly parse: (text: string) => T | undefined;
  readonly format: (value: T) => string;
}

const element = <T>(e: ElementType<T>) => e;

/** `2024-01-01 10:00:00+05:30` (or `+05`) as a `DateTime.Utc`. */
const parseInstant = (text: string): DateTime.Utc | undefined => {
  const iso = text.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
  const dt = DateTime.make(iso);
  return dt._tag === "Some" ? DateTime.toUtc(dt.value) : undefined;
};

const elements = {
  int4range: element<number>({
    sqlType: "integer",
    schema: Schema.Number,
    parse: (s) => (Number.isFinite(Number(s)) ? Number(s) : undefined),
    format: String,
  }),
  int8range: element<bigint>({
    sqlType: "bigint",
    schema: Schema.BigInt,
    parse: (s) => {
      try {
        return BigInt(s);
      } catch {
        return undefined;
      }
    },
    format: String,
  }),
  numrange: element<BigDecimal.BigDecimal>({
    sqlType: "numeric",
    schema: Schema.BigDecimal,
    parse: (s) => {
      const d = BigDecimal.fromString(s);
      return d._tag === "Some" ? d.value : undefined;
    },
    format: BigDecimal.format,
  }),
  daterange: element<string>({
    sqlType: "date",
    schema: Schema.String,
    parse: (s) => s,
    format: (s) => s,
  }),
  tsrange: element<string>({
    sqlType: "timestamp",
    schema: Schema.String,
    parse: (s) => s,
    format: (s) => s,
  }),
  tstzrange: element<DateTime.Utc>({
    sqlType: "timestamptz",
    schema: Schema.DateTimeUtc,
    parse: parseInstant,
    format: DateTime.formatIso,
  }),
};

/** A range type's name. */
export type RangeType = keyof typeof elements;

/** The element type of a range type. */
export type ElementOf<R extends RangeType> =
  (typeof elements)[R] extends ElementType<infer T> ? T : never;

/** A range codec's SQL types, for casts. @internal */
export interface RangeInfo {
  /** The range type: `int4range`. */
  readonly base: RangeType;
  /** The column's type: the range type, or its multirange. */
  readonly sqlType: string;
  /** The element's SQL type: `integer`. */
  readonly element: string;
  readonly multi: boolean;
}

const elementCodecs = new Map<RangeType, AnyCodec>();

/**
 * An element as text, for binding (cast to its SQL type) and reading
 * (cast to text): the same format on every driver. @internal
 */
export const elementCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<ElementOf<R>, string, never, never> => {
  const cached = elementCodecs.get(type);
  if (cached) return cached as never;
  const e = elements[type] as unknown as ElementType<ElementOf<R>>;
  const codec = Schema.String.pipe(
    Schema.decodeTo(
      e.schema,
      SchemaTransformation.transformEffect({
        decode: (text: string) => {
          const v = e.parse(text);
          return v === undefined
            ? Effect.fail(invalid(`Expected a ${e.sqlType}`, text))
            : Effect.succeed(v);
        },
        encode: (v: ElementOf<R>) => Effect.succeed(e.format(v)),
      }),
    ),
  );
  elementCodecs.set(type, codec);
  return codec;
};

const infos = new WeakMap<object, RangeInfo>();

/** The SQL types of a range or multirange codec (through `NullOr`). @internal */
export const infoOf = (schema: AnyCodec): RangeInfo | undefined => {
  const found = infos.get(schema);
  if (found) return found;
  const members = (schema as { readonly members?: ReadonlyArray<AnyCodec> }).members;
  if (members) for (const m of members) if (infos.has(m)) return infos.get(m);
  return undefined;
};

const rangeCodecs = new Map<RangeType, AnyCodec>();
const multirangeCodecs = new Map<RangeType, AnyCodec>();

const typeSchema = <T>(e: ElementType<T>) =>
  Schema.Union([
    Schema.Literal("empty"),
    Schema.Struct({
      lower: Schema.NullOr(e.schema),
      upper: Schema.NullOr(e.schema),
      bounds: Schema.Literals(["[)", "[]", "(]", "()"]),
    }),
  ]) as unknown as Schema.Codec<Range<T>, Range<T>, never, never>;

const decodeRange = <T>(e: ElementType<T>, text: string): Range<T> | undefined => {
  const [r, end] = readRange(text, 0);
  if (!r || end !== text.length) return undefined;
  let ok = true;
  const out = mapRange(r, (s) => {
    const v = e.parse(s);
    if (v === undefined) ok = false;
    return v as T;
  });
  return ok ? out : undefined;
};

/** The codec of a range type: Postgres's text format to a `Range`. @internal */
export const rangeCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<Range<ElementOf<R>>, string, never, never> => {
  const cached = rangeCodecs.get(type);
  if (cached) return cached as never;
  const e = elements[type] as unknown as ElementType<ElementOf<R>>;
  const codec = Schema.String.pipe(
    Schema.decodeTo(
      typeSchema(e),
      SchemaTransformation.transformEffect({
        decode: (text: string) => {
          const r = decodeRange(e, text);
          return r === undefined
            ? Effect.fail(invalid(`Expected a ${type}`, text))
            : Effect.succeed(r);
        },
        encode: (r: Range<ElementOf<R>>) => Effect.succeed(formatRange(mapRange(r, e.format))),
      }),
    ),
  );
  infos.set(codec, { base: type, sqlType: type, element: e.sqlType, multi: false });
  rangeCodecs.set(type, codec);
  return codec;
};

/** The codec of a multirange type: Postgres's text format to ranges. @internal */
export const multirangeCodec = <R extends RangeType>(
  type: R,
): Schema.Codec<Multirange<ElementOf<R>>, string, never, never> => {
  const cached = multirangeCodecs.get(type);
  if (cached) return cached as never;
  const e = elements[type] as unknown as ElementType<ElementOf<R>>;
  const multi = type.replace("range", "multirange");
  const codec = Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(typeSchema(e)),
      SchemaTransformation.transformEffect({
        decode: (text: string) => {
          const fail = Effect.fail(invalid(`Expected a ${multi}`, text));
          if (text[0] !== "{" || text[text.length - 1] !== "}") return fail;
          const out: Array<Range<ElementOf<R>>> = [];
          let i = 1;
          while (i < text.length - 1) {
            const [r, end] = readRange(text, i);
            if (!r) return fail;
            const decoded = decodeRange(e, text.slice(i, end));
            if (decoded === undefined) return fail;
            out.push(decoded);
            i = end;
            if (text[i] === ",") i++;
          }
          return Effect.succeed(out);
        },
        encode: (rs: Multirange<ElementOf<R>>) =>
          Effect.succeed(`{${rs.map((r) => formatRange(mapRange(r, e.format))).join(",")}}`),
      }),
    ),
  );
  infos.set(codec, { base: type, sqlType: multi, element: e.sqlType, multi: true });
  multirangeCodecs.set(type, codec);
  return codec;
};
