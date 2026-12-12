/**
 * SQL functions and operators only Postgres has. Each carries
 * `Dialect.PostgresOnly`, so a query over SQLite or portable tables that uses
 * one is a type error. Functions both dialects have are exported flat from
 * the core package (`lower`, `round`, `now`...).
 *
 *     db.select({ day: Postgres.dateTrunc("day", events.at), n: count() })
 *       .from(events)
 *       .groupBy(Postgres.dateTrunc("day", events.at))
 */
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import {
  aggregate,
  type AggregateOrder,
  aggregateOrder,
  type AnyCodec,
  type Expr,
  type FilterableAggregate,
  filterableAggregate,
  type ColumnValue,
  isExpr,
  isSubquery,
  make,
  parenthesized,
  type SingleColumn,
  singleColumn,
  type Subquery,
  type Node,
  param,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  type Windowable,
} from "@thomasfosterau/effect-orm/Expr";
import type { Arg, Nullable } from "@thomasfosterau/effect-orm/Functions";

/** A result: Postgres only. `NoInfer`, as in core's functions. */
type Result<T, L extends string> = NoInfer<Expr<T, L | PostgresOnly>>;

type ArgType<A> = A extends Expr<infer T, any> ? T : A;
type ArgTables<A> = A extends Expr<any, infer L> ? L : never;

type Str = string | null;

const NullableText: AnyCodec = Schema.NullOr(Schema.String);
const NullableNumber: AnyCodec = Schema.NullOr(SqlNumber);
const NullableInstant: AnyCodec = Schema.NullOr(Schema.DateTimeUtcFromDate);

const arg = (a: unknown, schema: AnyCodec): Node => (isExpr(a) ? a.node : param(a, schema));

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: Array<string | Node> = [`${name}(`];
  args.forEach((a, i) => parts.push(...(i === 0 ? [a] : [", ", a])));
  parts.push(")");
  return raw(...parts);
};

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

const text1 =
  (name: string) =>
  <T extends Str, L extends string>(s: Expr<T, L>): Result<Nullable<T, string>, L> =>
    make(call(name, [s.node]), NullableText);

/** `initcap(s)`: the first letter of each word upper case, the rest lower. */
export const initcap = text1("initcap");
/** `reverse(s)`. */
export const reverse = text1("reverse");
/** `md5(s)`: the MD5 hash, as 32 hex digits. */
export const md5 = text1("md5");

const padder =
  (name: string) =>
  <
    T extends Str,
    L extends string,
    const N extends Arg<number>,
    const F extends Arg<string> = never,
  >(
    s: Expr<T, L>,
    length: N,
    fill?: F,
  ): Result<Nullable<T | ArgType<N> | ArgType<F>, string>, L | ArgTables<N> | ArgTables<F>> =>
    make(
      call(
        name,
        fill === undefined
          ? [s.node, arg(length, SqlInt)]
          : [s.node, arg(length, SqlInt), arg(fill, Schema.String)],
      ),
      NullableText,
    );

/** `lpad(s, length, fill)`: padded on the left (with spaces by default), or cut, to `length`. */
export const lpad = padder("lpad");
/** `rpad(s, length, fill)`: padded on the right (with spaces by default), or cut, to `length`. */
export const rpad = padder("rpad");

/** `repeat(s, n)`. */
export const repeat = <T extends Str, L extends string, const N extends Arg<number>>(
  s: Expr<T, L>,
  n: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> =>
  make(call("repeat", [s.node, arg(n, SqlInt)]), NullableText);

/** `split_part(s, delimiter, n)`: the `n`th field (from 1; negative counts from the end). */
export const splitPart = <
  T extends Str,
  L extends string,
  const D extends Arg<string>,
  const N extends Arg<number>,
>(
  s: Expr<T, L>,
  delimiter: D,
  n: N,
): Result<Nullable<T | ArgType<D> | ArgType<N>, string>, L | ArgTables<D> | ArgTables<N>> =>
  make(call("split_part", [s.node, arg(delimiter, Schema.String), arg(n, SqlInt)]), NullableText);

/**
 * `regexp_replace(s, pattern, replacement, flags)`: the first match replaced,
 * or every match with the `g` flag (`i` ignores case).
 */
export const regexpReplace = <
  T extends Str,
  L extends string,
  const P extends Arg<string>,
  const R extends Arg<string>,
>(
  s: Expr<T, L>,
  pattern: P,
  replacement: R,
  flags?: string,
): Result<Nullable<T | ArgType<P> | ArgType<R>, string>, L | ArgTables<P> | ArgTables<R>> =>
  make(
    call("regexp_replace", [
      s.node,
      arg(pattern, Schema.String),
      arg(replacement, Schema.String),
      ...(flags === undefined ? [] : [param(flags, Schema.String)]),
    ]),
    NullableText,
  );

/** `concat_ws(separator, ...parts)`: joined with `separator`, NULL parts skipped. */
export const concatWs = <const P extends ReadonlyArray<Arg<string>>>(
  separator: string,
  ...parts: P
): Result<string, ArgTables<P[number]>> =>
  make(
    call("concat_ws", [
      param(separator, Schema.String),
      // concat_ws takes "any": a plain value needs its type.
      ...parts.map((p) =>
        isExpr(p) ? p.node : raw("CAST(", param(p, Schema.String), " AS text)"),
      ),
    ]),
    Schema.String,
  );

const predicate = <T, L extends string>(node: Node): Expr<T, L> => make(node, SqlBoolean);

/** `s ~ pattern` (or `~*`, ignoring case): whether a POSIX regular expression matches. */
export const matches = <T extends Str, L extends string, const P extends Arg<string>>(
  s: Expr<T, L>,
  pattern: P,
  options?: { readonly caseInsensitive?: boolean },
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(
    raw("(", s.node, options?.caseInsensitive ? " ~* " : " ~ ", arg(pattern, Schema.String), ")"),
  );

/** `s ILIKE pattern`: `LIKE`, ignoring case. */
export const ilike = <T extends Str, L extends string, const P extends Arg<string>>(
  s: Expr<T, L>,
  pattern: P,
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(raw("(", s.node, " ILIKE ", arg(pattern, Schema.String), ")"));

/** `starts_with(s, prefix)` (Postgres 11+). */
export const startsWith = <T extends Str, L extends string, const P extends Arg<string>>(
  s: Expr<T, L>,
  prefix: P,
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(call("starts_with", [s.node, arg(prefix, Schema.String)]));

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

type Instant = DateTime.Utc | null;

/** The units `date_trunc` and `extract` take. */
export type TimeUnit =
  | "microseconds"
  | "milliseconds"
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year"
  | "decade"
  | "century"
  | "millennium";

/** The fields `extract` takes: the units, and the ones that aren't. */
export type TimeField =
  | Exclude<TimeUnit, "microseconds" | "milliseconds" | "second">
  | "microseconds"
  | "milliseconds"
  | "second"
  | "dow"
  | "isodow"
  | "doy"
  | "epoch"
  | "isoyear"
  | "julian"
  | "timezone"
  | "timezone_hour"
  | "timezone_minute";

const units: ReadonlySet<string> = new Set<TimeField>([
  "microseconds",
  "milliseconds",
  "second",
  "minute",
  "hour",
  "day",
  "week",
  "month",
  "quarter",
  "year",
  "decade",
  "century",
  "millennium",
  "dow",
  "isodow",
  "doy",
  "epoch",
  "isoyear",
  "julian",
  "timezone",
  "timezone_hour",
  "timezone_minute",
]);

/** A unit or field, checked against the known ones: it is written into the SQL. */
const checkedUnit = (unit: string): string => {
  if (!units.has(unit)) throw new Error(`Unknown time unit: ${unit}`);
  return unit;
};

/**
 * `date_trunc(unit, at)`: the timestamp rounded down to the `unit`, in the
 * session's time zone (or `timeZone`, Postgres 12+).
 */
export const dateTrunc = <T extends Instant, L extends string>(
  unit: TimeUnit,
  at: Expr<T, L>,
  timeZone?: string,
): Result<Nullable<T, DateTime.Utc>, L> =>
  make(
    call("date_trunc", [
      raw(`'${checkedUnit(unit)}'`),
      at.node,
      ...(timeZone === undefined ? [] : [param(timeZone, Schema.String)]),
    ]),
    NullableInstant,
  );

/** `EXTRACT(field FROM at)`: one field of a timestamp, as a number (`epoch` in seconds). */
export const extract = <T extends Instant, L extends string>(
  field: TimeField,
  at: Expr<T, L>,
): Result<Nullable<T, number>, L> =>
  make(raw(`EXTRACT(${checkedUnit(field)} FROM `, at.node, ")"), NullableNumber);

/** `to_char(at, format)`: the timestamp formatted (`"YYYY-MM-DD HH24:MI"`). */
export const toChar = <T extends Instant, L extends string, const F extends Arg<string>>(
  at: Expr<T, L>,
  format: F,
): Result<Nullable<T | ArgType<F>, string>, L | ArgTables<F>> =>
  make(call("to_char", [at.node, arg(format, Schema.String)]), NullableText);

/** `to_timestamp(seconds)`: the instant `seconds` after the Unix epoch. */
export const toTimestamp = <const S extends Arg<number>>(
  seconds: S,
): Result<Nullable<ArgType<S>, DateTime.Utc>, ArgTables<S>> =>
  make(call("to_timestamp", [arg(seconds, SqlNumber)]), NullableInstant);

/** `clock_timestamp()`: the current time, changing during a statement (unlike `now()`). */
export const clockTimestamp = (): Result<DateTime.Utc, never> =>
  make(raw("clock_timestamp()"), Schema.DateTimeUtcFromDate);

// ---------------------------------------------------------------------------
// Other
// ---------------------------------------------------------------------------

/** `gen_random_uuid()` (Postgres 13+): a random version 4 UUID. */
export const genRandomUuid = (): Result<string, never> =>
  make(raw("gen_random_uuid()"), Schema.String);

/** `random()`: a random number in [0, 1). */
export const random = (): Result<number, never> => make(raw("random()"), SqlNumber);

/** `pg_typeof(x)`: the type of a value, as its name. */
export const pgTypeof = <T, L extends string>(x: Expr<T, L>): Result<string, L> =>
  make(raw("pg_typeof(", x.node, ")::text"), Schema.String);

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

/**
 * `array_agg(e)`: the group's values (NULLs included) as an array, or NULL
 * over no rows. With `{ orderBy }` the array is in that order, and can't
 * also be windowed. Elements must be types the driver parses itself, as for
 * array columns.
 */
export function arrayAgg<T, L extends string, O extends string = never>(
  e: Expr<T, L>,
  options: AggregateOrder<O>,
): NoInfer<FilterableAggregate<ReadonlyArray<T> | null, L | O | PostgresOnly>>;
export function arrayAgg<T, L extends string>(
  e: Expr<T, L>,
): Windowable<ReadonlyArray<T> | null, L | PostgresOnly>;
export function arrayAgg(
  e: Expr<unknown, string>,
  options?: AggregateOrder<string>,
): Windowable<unknown, string> | FilterableAggregate<unknown, string> {
  const call = raw("array_agg(", e.node, ...aggregateOrder(options), ")");
  const schema = Schema.NullOr(Schema.Array(e.schema));
  return options ? filterableAggregate(call, schema) : aggregate(call, schema);
}

/** `bool_and(p)`: whether `p` holds on every row (NULLs skipped), or NULL over none. */
export const boolAnd = <L extends string>(
  p: Expr<boolean | null, L>,
): Windowable<boolean | null, L | PostgresOnly> =>
  aggregate(raw("bool_and(", p.node, ")"), Schema.NullOr(SqlBoolean));

/** `bool_or(p)`: whether `p` holds on some row (NULLs skipped), or NULL over none. */
export const boolOr = <L extends string>(
  p: Expr<boolean | null, L>,
): Windowable<boolean | null, L | PostgresOnly> =>
  aggregate(raw("bool_or(", p.node, ")"), Schema.NullOr(SqlBoolean));

type Num = number | null;

const stat =
  (name: string) =>
  <L extends string>(e: Expr<Num, L>): Windowable<number | null, L | PostgresOnly> =>
    aggregate(raw(`${name}(`, e.node, ")"), NullableNumber);

/** `stddev(e)` (the sample standard deviation), or NULL over fewer than two rows. */
export const stddev = stat("stddev");
/** `stddev_pop(e)`: the population standard deviation. */
export const stddevPop = stat("stddev_pop");
/** `stddev_samp(e)`: the sample standard deviation (as `stddev`). */
export const stddevSamp = stat("stddev_samp");
/** `variance(e)` (the sample variance), or NULL over fewer than two rows. */
export const variance = stat("variance");
/** `var_pop(e)`: the population variance. */
export const varPop = stat("var_pop");
/** `var_samp(e)`: the sample variance (as `variance`). */
export const varSamp = stat("var_samp");

const stat2 =
  (name: string) =>
  <L1 extends string, L2 extends string>(
    y: Expr<Num, L1>,
    x: Expr<Num, L2>,
  ): Windowable<number | null, L1 | L2 | PostgresOnly> =>
    aggregate(raw(`${name}(`, y.node, ", ", x.node, ")"), NullableNumber);

/** `corr(y, x)`: the correlation coefficient. */
export const corr = stat2("corr");
/** `covar_pop(y, x)`: the population covariance. */
export const covarPop = stat2("covar_pop");
/** `covar_samp(y, x)`: the sample covariance. */
export const covarSamp = stat2("covar_samp");
/** `regr_slope(y, x)`: the slope of the least-squares line. */
export const regrSlope = stat2("regr_slope");
/** `regr_intercept(y, x)`: the y-intercept of the least-squares line. */
export const regrIntercept = stat2("regr_intercept");

/** The sort of an ordered-set aggregate's `WITHIN GROUP (ORDER BY e ...)`. */
export interface WithinGroup {
  readonly direction?: "asc" | "desc";
}

const withinGroup = (e: Expr<unknown, string>, options: WithinGroup | undefined): Node =>
  raw(" WITHIN GROUP (ORDER BY ", e.node, options?.direction === "desc" ? " DESC)" : ")");

const fraction = (f: number): string => {
  if (!(f >= 0 && f <= 1)) throw new Error(`A percentile is a fraction from 0 to 1, not ${f}`);
  return String(f);
};

/**
 * `percentile_cont(f) WITHIN GROUP (ORDER BY e)`: the value at fraction `f`
 * (0 to 1) of the sorted values, interpolated: `percentileCont(0.5, x)` is
 * the median. NULL over no rows. An ordered-set aggregate: it takes
 * `.filter(...)` but no window.
 */
export const percentileCont = <L extends string>(
  f: number,
  e: Expr<Num, L>,
  options?: WithinGroup,
): FilterableAggregate<number | null, L | PostgresOnly> =>
  filterableAggregate(
    raw(`percentile_cont(${fraction(f)})`, withinGroup(e, options)),
    NullableNumber,
  );

/**
 * `percentile_disc(f) WITHIN GROUP (ORDER BY e)`: the first value at or
 * past fraction `f` of the sorted values, one of the inputs (of any sortable
 * type), or NULL over no rows.
 */
export const percentileDisc = <T, L extends string>(
  f: number,
  e: Expr<T, L>,
  options?: WithinGroup,
): FilterableAggregate<T | null, L | PostgresOnly> =>
  filterableAggregate(
    raw(`percentile_disc(${fraction(f)})`, withinGroup(e, options)),
    Schema.NullOr(e.schema),
  );

/**
 * `mode() WITHIN GROUP (ORDER BY e)`: the most frequent value (the first
 * in the sort order among ties), or NULL over no rows.
 */
export const mode = <T, L extends string>(
  e: Expr<T, L>,
  options?: WithinGroup,
): FilterableAggregate<T | null, L | PostgresOnly> =>
  filterableAggregate(raw("mode()", withinGroup(e, options)), Schema.NullOr(e.schema));

const hypothetical =
  (name: string, schema: AnyCodec) =>
  <T, L extends string, L2 extends string = never>(
    value: NoInfer<T> | Expr<NoInfer<T> | null, L2>,
    e: Expr<T, L>,
    options?: WithinGroup,
  ): NoInfer<FilterableAggregate<number, L | L2 | PostgresOnly>> =>
    filterableAggregate(
      raw(`${name}(`, arg(value, e.schema), ")", withinGroup(e, options)),
      schema,
    );

/**
 * `rank(value) WITHIN GROUP (ORDER BY e)`: the rank `value` would have
 * among the group's sorted values, with gaps (1 when it would sort first,
 * and over no rows). A hypothetical-set aggregate: it takes `.filter(...)`
 * but no window.
 */
export const hypotheticalRank = hypothetical("rank", SqlInt);
/** `dense_rank(value) WITHIN GROUP (ORDER BY e)`: like `hypotheticalRank`, without gaps. */
export const hypotheticalDenseRank = hypothetical("dense_rank", SqlInt);
/** `percent_rank(value) WITHIN GROUP (ORDER BY e)`: `(rank - 1) / rows`, from 0 to 1. */
export const hypotheticalPercentRank = hypothetical("percent_rank", SqlNumber);
/** `cume_dist(value) WITHIN GROUP (ORDER BY e)`: the fraction of rows, `value` included, at or before it. */
export const hypotheticalCumeDist = hypothetical("cume_dist", SqlNumber);

/** What `any` and `all` quantify over: a one-field subquery, or an array expression. */
export interface Quantifier {
  <Row, O extends string>(
    query: Subquery<Row, O> & SingleColumn<Row>,
  ): NoInfer<Expr<ColumnValue<Row>, O | PostgresOnly>>;
  <T, L extends string>(
    array: Expr<ReadonlyArray<T> | null, L>,
  ): NoInfer<Expr<T, L | PostgresOnly>>;
}

const quantifier =
  (word: "ANY" | "ALL"): Quantifier =>
  (source: unknown): any => {
    if (isSubquery(source)) {
      const schema = singleColumn(source);
      return make(raw(`${word} `, parenthesized(source)), schema);
    }
    const e = source as Expr<unknown, string>;
    return make(raw(`${word} (`, e.node, ")"), Schema.Unknown);
  };

/**
 * `= ANY (subquery | array)`: as the right side of a comparison, true when
 * it holds for some value: `eq(posts.authorId, Postgres.any(admins))`,
 * `gt(t.score, Postgres.any(t.thresholds))`. False over no values.
 */
export const any: Quantifier = quantifier("ANY");
/**
 * `> ALL (subquery | array)`: as the right side of a comparison, true when
 * it holds for every value (and so over no values).
 */
export const all: Quantifier = quantifier("ALL");
