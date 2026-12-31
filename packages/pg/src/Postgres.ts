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
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as HashSet from "effect/HashSet";
import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import {
  type Aggregate,
  aggregate,
  type AggregateOrder,
  aggregateOrder,
  type AnyCodec,
  BigIntFromInt,
  type Expr,
  type FilterableAggregate,
  type NonNull,
  nonNull,
  nullable,
  type OrNullable,
  resultOf,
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
  type SubqueryNode,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  variant,
  type Windowable,
} from "@thomasfosterau/effect-orm/Expr";
import type { Arg, Nullable } from "@thomasfosterau/effect-orm/Functions";
import { Table } from "@thomasfosterau/effect-orm";
import * as Range from "./Range.ts";
import * as Sequence from "./Sequence.ts";
import { withLocalSettings } from "./internal/settings.ts";
import {
  type Derived,
  type GroupingSet,
  GroupingSetId,
  type MergeAction,
} from "@thomasfosterau/effect-orm/Query";
import * as Array from "effect/Array";
import * as Record from "effect/Record";

/** A result: Postgres only. `NoInfer`, as in core's functions. */
type Result<T, L extends string> = NoInfer<Expr<T, L | PostgresOnly>>;

type ArgType<A> = A extends Expr<infer T, any> ? T : A;
type ArgTables<A> = A extends Expr<any, infer L> ? L : never;

type Str = OrNullable<string>;

/** Results are NULL when an argument is, so their codecs follow the arguments'. */
const text = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(Schema.String, ...args);
const number = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlNumber, ...args);
const instant = (...args: ReadonlyArray<unknown>): AnyCodec =>
  resultOf(Schema.DateTimeUtcFromDate, ...args);
const int = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlInt, ...args);

const arg = (value: unknown, schema: AnyCodec): Node =>
  isExpr(value) ? value.node : param(value, schema);

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args.forEach((node, index) => parts.push(...(index === 0 ? [node] : [", ", node])));
  parts.push(")");
  return raw(...parts);
};

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

const text1 =
  (name: string) =>
  <T extends Str, L extends string>(expr: Expr<T, L>): Result<Nullable<T, string>, L> =>
    make(call(name, [expr.node]), text(expr));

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
    expr: Expr<T, L>,
    length: N,
    fill?: F,
  ): Result<Nullable<T | ArgType<N> | ArgType<F>, string>, L | ArgTables<N> | ArgTables<F>> =>
    make(
      call(
        name,
        fill === undefined
          ? [expr.node, arg(length, SqlInt)]
          : [expr.node, arg(length, SqlInt), arg(fill, Schema.String)],
      ),
      text(expr, length, fill),
    );

/** `lpad(s, length, fill)`: padded on the left (with spaces by default), or cut, to `length`. */
export const lpad = padder("lpad");
/** `rpad(s, length, fill)`: padded on the right (with spaces by default), or cut, to `length`. */
export const rpad = padder("rpad");

/** `repeat(s, n)`. */
export const repeat = <T extends Str, L extends string, const N extends Arg<number>>(
  expr: Expr<T, L>,
  value: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> =>
  make(call("repeat", [expr.node, arg(value, SqlInt)]), text(expr, value));

/** `split_part(s, delimiter, n)`: the `n`th field (from 1; negative counts from the end). */
export const splitPart = <
  T extends Str,
  L extends string,
  const D extends Arg<string>,
  const N extends Arg<number>,
>(
  expr: Expr<T, L>,
  delimiter: D,
  value: N,
): Result<Nullable<T | ArgType<D> | ArgType<N>, string>, L | ArgTables<D> | ArgTables<N>> =>
  make(
    call("split_part", [expr.node, arg(delimiter, Schema.String), arg(value, SqlInt)]),
    text(expr, delimiter, value),
  );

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
  expr: Expr<T, L>,
  pattern: P,
  replacement: R,
  flags?: string,
): Result<Nullable<T | ArgType<P> | ArgType<R>, string>, L | ArgTables<P> | ArgTables<R>> =>
  make(
    call("regexp_replace", [
      expr.node,
      arg(pattern, Schema.String),
      arg(replacement, Schema.String),
      ...(flags === undefined ? [] : [param(flags, Schema.String)]),
    ]),
    text(expr, pattern, replacement, flags),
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
      ...parts.map((part) =>
        isExpr(part) ? part.node : raw("CAST(", param(part, Schema.String), " AS text)"),
      ),
    ]),
    Schema.String,
  );

const predicate = <T, L extends string>(node: Node, ...args: ReadonlyArray<unknown>): Expr<T, L> =>
  make(node, resultOf(SqlBoolean, ...args));

/** `s ~ pattern` (or `~*`, ignoring case): whether a POSIX regular expression matches. */
export const matches = <T extends Str, L extends string, const P extends Arg<string>>(
  expr: Expr<T, L>,
  pattern: P,
  options?: { readonly caseInsensitive?: boolean },
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(
    raw(
      "(",
      expr.node,
      options?.caseInsensitive ? " ~* " : " ~ ",
      arg(pattern, Schema.String),
      ")",
    ),
    expr,
    pattern,
  );

/** `s ILIKE pattern`: `LIKE`, ignoring case. */
export const ilike = <T extends Str, L extends string, const P extends Arg<string>>(
  expr: Expr<T, L>,
  pattern: P,
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(raw("(", expr.node, " ILIKE ", arg(pattern, Schema.String), ")"), expr, pattern);

/** `starts_with(s, prefix)` (Postgres 11+). */
export const startsWith = <T extends Str, L extends string, const P extends Arg<string>>(
  expr: Expr<T, L>,
  prefix: P,
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  predicate(call("starts_with", [expr.node, arg(prefix, Schema.String)]), expr, prefix);

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

type Instant = OrNullable<DateTime.Utc>;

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

const units: HashSet.HashSet<string> = HashSet.fromIterable<TimeField>([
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
  if (!HashSet.has(units, unit))
    throw new DeclarationError({ message: `Unknown time unit: ${unit}` });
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
    instant(unit, at, timeZone),
  );

/** `EXTRACT(field FROM at)`: one field of a timestamp, as a number (`epoch` in seconds). */
export const extract = <T extends Instant, L extends string>(
  field: TimeField,
  at: Expr<T, L>,
): Result<Nullable<T, number>, L> =>
  make(raw(`EXTRACT(${checkedUnit(field)} FROM `, at.node, ")"), number(field, at));

/** `to_char(at, format)`: the timestamp formatted (`"YYYY-MM-DD HH24:MI"`). */
export const toChar = <T extends Instant, L extends string, const F extends Arg<string>>(
  at: Expr<T, L>,
  format: F,
): Result<Nullable<T | ArgType<F>, string>, L | ArgTables<F>> =>
  make(call("to_char", [at.node, arg(format, Schema.String)]), text(at, format));

/** `to_timestamp(seconds)`: the instant `seconds` after the Unix epoch. */
export const toTimestamp = <const S extends Arg<number>>(
  seconds: S,
): Result<Nullable<ArgType<S>, DateTime.Utc>, ArgTables<S>> =>
  make(call("to_timestamp", [arg(seconds, SqlNumber)]), instant(seconds));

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
export const pgTypeof = <T, L extends string>(expr: Expr<T, L>): Result<string, L> =>
  make(raw("pg_typeof(", expr.node, ")::text"), Schema.String);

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
): NoInfer<FilterableAggregate<Option.Option<ReadonlyArray<T>>, L | O | PostgresOnly>>;
export function arrayAgg<T, L extends string>(
  e: Expr<T, L>,
): Windowable<Option.Option<ReadonlyArray<T>>, L | PostgresOnly>;
export function arrayAgg(
  expr: Expr<unknown, string>,
  options?: AggregateOrder<string>,
): Windowable<unknown, string> | FilterableAggregate<unknown, string> {
  const callNode = raw("array_agg(", expr.node, ...aggregateOrder(options), ")");
  const schema = nullable(Schema.Array(expr.schema));
  return options ? filterableAggregate(callNode, schema) : aggregate(callNode, schema);
}

/** `bool_and(p)`: whether `p` holds on every row (NULLs skipped), or NULL over none. */
export const boolAnd = <L extends string>(
  expr: Expr<OrNullable<boolean>, L>,
): Windowable<Option.Option<boolean>, L | PostgresOnly> =>
  aggregate(raw("bool_and(", expr.node, ")"), nullable(SqlBoolean));

/** `bool_or(p)`: whether `p` holds on some row (NULLs skipped), or NULL over none. */
export const boolOr = <L extends string>(
  expr: Expr<OrNullable<boolean>, L>,
): Windowable<Option.Option<boolean>, L | PostgresOnly> =>
  aggregate(raw("bool_or(", expr.node, ")"), nullable(SqlBoolean));

type Num = OrNullable<number>;

const stat =
  (name: string) =>
  <L extends string>(expr: Expr<Num, L>): Windowable<Option.Option<number>, L | PostgresOnly> =>
    aggregate(raw(`${name}(`, expr.node, ")"), nullable(SqlNumber));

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
    firstExpr: Expr<Num, L1>,
    secondExpr: Expr<Num, L2>,
  ): Windowable<Option.Option<number>, L1 | L2 | PostgresOnly> =>
    aggregate(raw(`${name}(`, firstExpr.node, ", ", secondExpr.node, ")"), nullable(SqlNumber));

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

const withinGroup = (expr: Expr<unknown, string>, options?: WithinGroup): Node =>
  raw(" WITHIN GROUP (ORDER BY ", expr.node, options?.direction === "desc" ? " DESC)" : ")");

const fraction = (value: number): string => {
  if (!(value >= 0 && value <= 1))
    throw new DeclarationError({
      message: `A percentile is a fraction from 0 to 1, not ${value}`,
    });
  return String(value);
};

/**
 * `percentile_cont(f) WITHIN GROUP (ORDER BY e)`: the value at fraction `f`
 * (0 to 1) of the sorted values, interpolated: `percentileCont(0.5, x)` is
 * the median. NULL over no rows. An ordered-set aggregate: it takes
 * `.filter(...)` but no window.
 */
export const percentileCont = <L extends string>(
  value: number,
  expr: Expr<Num, L>,
  options?: WithinGroup,
): FilterableAggregate<Option.Option<number>, L | PostgresOnly> =>
  filterableAggregate(
    raw(`percentile_cont(${fraction(value)})`, withinGroup(expr, options)),
    nullable(SqlNumber),
  );

/**
 * `percentile_disc(f) WITHIN GROUP (ORDER BY e)`: the first value at or
 * past fraction `f` of the sorted values, one of the inputs (of any sortable
 * type), or NULL over no rows.
 */
export const percentileDisc = <T, L extends string>(
  value: number,
  expr: Expr<T, L>,
  options?: WithinGroup,
): FilterableAggregate<Option.Option<T>, L | PostgresOnly> =>
  filterableAggregate(
    raw(`percentile_disc(${fraction(value)})`, withinGroup(expr, options)),
    nullable(expr.schema),
  );

/**
 * `mode() WITHIN GROUP (ORDER BY e)`: the most frequent value (the first
 * in the sort order among ties), or NULL over no rows.
 */
export const mode = <T, L extends string>(
  expr: Expr<T, L>,
  options?: WithinGroup,
): FilterableAggregate<Option.Option<T>, L | PostgresOnly> =>
  filterableAggregate(raw("mode()", withinGroup(expr, options)), nullable(expr.schema));

const hypothetical =
  (name: string, schema: AnyCodec) =>
  <T, L extends string, L2 extends string = never>(
    value: NoInfer<T> | Expr<OrNullable<NoInfer<T>>, L2>,
    expr: Expr<T, L>,
    options?: WithinGroup,
  ): NoInfer<FilterableAggregate<number, L | L2 | PostgresOnly>> =>
    filterableAggregate(
      raw(`${name}(`, arg(value, expr.schema), ")", withinGroup(expr, options)),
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
    array: Expr<OrNullable<ReadonlyArray<T>>, L>,
  ): NoInfer<Expr<T, L | PostgresOnly>>;
}

const quantifier =
  (word: "ANY" | "ALL"): Quantifier =>
  (source: unknown): any => {
    if (isSubquery(source)) {
      const schema = singleColumn(source);
      return make(raw(`${word} `, parenthesized(source)), schema);
    }
    // SAFETY: what is left of `Quantifier`'s arguments after a subquery is an array expression.
    const currentSource = source as Expr<unknown, string>;
    return make(raw(`${word} (`, currentSource.node, ")"), Schema.Unknown);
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

const quoteId = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/**
 * The function calls of a `generateSeries` / `unnest` source, one per
 * column (ordinality aside), for `rowsFrom` to combine.
 */
const srfCalls = new WeakMap<
  object,
  {
    readonly calls: ReadonlyArray<Node>;
    readonly columns: ReadonlyArray<string>;
    readonly fields: globalThis.Record<string, AnyCodec>;
    readonly ordinality: boolean;
  }
>();

const seriesNumber = (count: number, type: string): Node =>
  raw("CAST(", param(count, Schema.Finite), ` AS ${type})`);

/**
 * `generate_series(start, stop, step)` as a source named `alias`: the
 * numbers from `start` to `stop` (inclusive) by `step` (default 1), in a
 * `value` column. Integers unless an argument has a fraction.
 *
 *     const days = Postgres.generateSeries("n", 1, 7)
 *     db.select({ n: days.value }).from(days)
 */
export const generateSeries = <const A extends string>(
  alias: A,
  start: number,
  stop: number,
  step?: number,
): Derived<A, { readonly value: number }, never, "postgres"> => {
  // One type for every argument: generate_series has no mixed versions.
  const type = [start, stop, step ?? 1].every(Number.isSafeInteger) ? "bigint" : "numeric";
  const callNode = raw(
    "generate_series(",
    seriesNumber(start, type),
    ", ",
    seriesNumber(stop, type),
    ...(step === undefined ? [] : [", ", seriesNumber(step, type)]),
    ")",
  );
  const table = Table.unsafeMakeDerived(
    alias,
    { value: SqlNumber },
    {
      sqlName: "",
      source: variant({ postgres: raw(callNode, ` AS ${quoteId(alias)}("value")`) }),
    },
  );
  srfCalls.set(table, {
    calls: [callNode],
    columns: ["value"],
    fields: { value: SqlNumber },
    ordinality: false,
  });
  // SAFETY: the table is built from the series' column, named by the alias, as the signature
  // states.
  return table as never;
};

/** What `unnest` takes for a column: a column builder (its codec and SQL type). */
export interface UnnestColumn<out T> {
  readonly schema: Schema.Codec<T, any, never, never>;
  readonly config: { readonly sqlType: string; readonly notNull: boolean };
  readonly _NotNull: boolean;
}

/** A column builder's value: NULL-able unless it is NOT NULL. */
type UnnestColumnValue<C> = C extends {
  readonly schema: Schema.Codec<infer T, any, never, never>;
  readonly _NotNull: infer NN;
}
  ? NN extends true
    ? T
    : Option.Option<T>
  : never;

type UnnestRow<C extends globalThis.Record<string, UnnestColumn<any>>, O extends string> = {
  readonly [K in keyof C]: UnnestColumnValue<C[K]>;
} & { readonly [K in O]: number };

/**
 * `unnest(a, b, ...)` as a source named `alias`: arrays given in the query
 * as columns, side by side (a shorter one is padded with NULLs, which the
 * types don't show: give arrays of one length). `{ ordinality: "n" }` adds
 * `WITH ORDINALITY`, each row's position from 1. One parameter per array,
 * however long, so it suits large lists better than `VALUES`.
 *
 *     const picks = Postgres.unnest("picks", { id: Column.integer(), label: Column.text() },
 *       { id: [1, 3], label: ["first", "third"] })
 */
export const unnest = <
  const A extends string,
  const C extends globalThis.Record<string, UnnestColumn<any>>,
  const O extends string = never,
>(
  alias: A,
  columns: C,
  arrays: {
    readonly [K in keyof C]: ReadonlyArray<UnnestColumnValue<C[K]>>;
  },
  options?: { readonly ordinality?: O },
): NoInfer<Derived<A, UnnestRow<C, O>, never, "postgres">> => {
  const keys = Record.keys(columns);
  if (Array.isReadonlyArrayEmpty(keys))
    throw new DeclarationError({ message: `unnest("${alias}") needs a column` });
  const codec = (col: UnnestColumn<any>): AnyCodec =>
    col.config.notNull ? col.schema : nullable(col.schema);
  const casts = Record.toEntries(columns).map(([key, col]) => {
    // SAFETY: `arrays` holds an array for each declared column, by key.
    const array = (arrays as globalThis.Record<string, ReadonlyArray<unknown>>)[key] ?? [];
    return raw("CAST(", param(array, Schema.Array(codec(col))), ` AS ${col.config.sqlType}[])`);
  });
  const args = casts.flatMap((cast, index) => (index ? [", ", cast] : [cast]));
  const ordinality = options?.ordinality;
  const names = [...keys, ...(ordinality ? [ordinality] : [])].map(quoteId).join(", ");
  const fields: globalThis.Record<string, AnyCodec> = Record.fromEntries(
    Record.toEntries(columns).map(([key, col]) => [key, codec(col)]),
  );
  const columnFields = { ...fields };
  if (ordinality) fields[ordinality] = SqlInt;
  const table = Table.unsafeMakeDerived(alias, fields, {
    sqlName: "",
    source: variant({
      postgres: raw(
        "unnest(",
        ...args,
        `)${ordinality ? " WITH ORDINALITY" : ""} AS ${quoteId(alias)}(${names})`,
      ),
    }),
  });
  srfCalls.set(table, {
    calls: casts.map((cast) => raw("unnest(", cast, ")")),
    columns: keys,
    fields: columnFields,
    ordinality: ordinality !== undefined,
  });
  // SAFETY: the table is built from the declared columns, named by the alias, as the signature
  // states.
  return table as never;
};

/** A `generateSeries` or `unnest` source, for `rowsFrom`. */
export type SetReturning = Derived<string, any, never, "postgres">;

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (
  i: infer I,
) => void
  ? I
  : never;

/** `rowsFrom`'s row: every source's columns, NULL past the end of a shorter one. */
type RowsFromRow<Ss extends ReadonlyArray<SetReturning>, O extends string> = PadRow<
  UnionToIntersection<SelectOf<Ss[number]>>
> & { readonly [K in O]: number };

/** Each source's row, distributed over a union of sources. */
type SelectOf<S> = S extends SetReturning ? Table.Select<S> : never;

type PadRow<R> = { readonly [K in keyof R]: Option.Option<NonNull<R[K]>> };

/**
 * `ROWS FROM (f(...), g(...))` as a source named `alias`: `generateSeries`
 * and `unnest` sources side by side, row by row. A shorter one is padded
 * with NULLs, so every column is nullable. The sources' column names must
 * differ. `{ ordinality: "n" }` adds `WITH ORDINALITY`, each row's position
 * from 1 (give it here, not to a source).
 *
 *     const pairs = Postgres.rowsFrom("pairs", [
 *       Postgres.generateSeries("s", 1, 3),
 *       Postgres.unnest("u", { label: Column.text() }, { label: ["a", "b"] }),
 *     ])
 *     db.select({ n: pairs.value, label: pairs.label }).from(pairs)
 */
export const rowsFrom = <
  const A extends string,
  const Ss extends readonly [SetReturning, ...Array<SetReturning>],
  const O extends string = never,
>(
  alias: A,
  sources: Ss,
  options?: { readonly ordinality?: O },
): Derived<A, RowsFromRow<Ss, O>, never, "postgres"> => {
  const calls: globalThis.Array<Node> = [];
  const fields: globalThis.Record<string, AnyCodec> = {};
  Array.forEach(sources, (source) => {
    const srf = srfCalls.get(source);
    if (!srf)
      throw new DeclarationError({
        message: `rowsFrom("${alias}") takes generateSeries and unnest sources`,
      });
    if (srf.ordinality)
      throw new DeclarationError({
        message: `rowsFrom("${alias}"): give ordinality to rowsFrom, not to its sources`,
      });
    calls.push(...srf.calls);
    Array.forEach(Record.toEntries(srf.fields), ([key, codec]) => {
      if (key in fields)
        throw new DeclarationError({
          message: `rowsFrom("${alias}"): two sources have a column "${key}"`,
        });
      fields[key] = nullable(codec);
    });
  });
  const ordinality = options?.ordinality;
  const names = [...Record.keys(fields), ...(ordinality ? [ordinality] : [])]
    .map(quoteId)
    .join(", ");
  if (ordinality) fields[ordinality] = SqlInt;
  // SAFETY: the table is built from the sources' columns, named by the alias, as the signature
  // states.
  return Table.unsafeMakeDerived(alias, fields, {
    sqlName: "",
    source: variant({
      postgres: raw(
        "ROWS FROM (",
        ...calls.flatMap((callNode, index) => (index ? [", ", callNode] : [callNode])),
        `)${ordinality ? " WITH ORDINALITY" : ""} AS ${quoteId(alias)}(${names})`,
      ),
    }),
  }) as never;
};

type Tables<Es extends ReadonlyArray<Expr<unknown, string>>> = Exclude<
  Es[number] extends Expr<unknown, infer L> ? L : never,
  PostgresOnly
>;

const list = (es: ReadonlyArray<Expr<unknown, string>>): globalThis.Array<Node | string> =>
  es.flatMap((expr, index) => (index ? [", ", expr.node] : [expr.node]));

const groupingSet = (node: Node): any => ({
  ...make(node, Schema.Unknown),
  [GroupingSetId]: true,
});

/**
 * `ROLLUP (a, b)` in `groupBy`: the groups by (a, b), then subtotals by (a),
 * then a grand total. The columns of the tables it names become nullable
 * in the result (subtotal rows hold NULL for them); tell those rows apart
 * with `grouping(...)`.
 */
export const rollup = <
  const Es extends readonly [Expr<unknown, string>, ...Array<Expr<unknown, string>>],
>(
  ...es: Es
): GroupingSet<Tables<Es>> => groupingSet(raw("ROLLUP (", ...list(es), ")"));

/** `CUBE (a, b)` in `groupBy`: the groups by every subset of the columns. */
export const cube = <
  const Es extends readonly [Expr<unknown, string>, ...Array<Expr<unknown, string>>],
>(
  ...es: Es
): GroupingSet<Tables<Es>> => groupingSet(raw("CUBE (", ...list(es), ")"));

/**
 * `GROUPING SETS ((a, b), (a), ())` in `groupBy`: the groups by each set
 * given; `[]` is the grand total.
 */
export const groupingSets = <const Ss extends ReadonlyArray<ReadonlyArray<Expr<unknown, string>>>>(
  ...sets: Ss
): GroupingSet<Tables<Ss[number]>> =>
  groupingSet(
    raw(
      "GROUPING SETS (",
      ...sets.flatMap((set, index) => [...(index ? [", "] : []), "(", ...list(set), ")"]),
      ")",
    ),
  );

/**
 * `GROUPING(a, b)`: a bit mask of the arguments the row is not grouped by
 * (the last argument is bit 0), so 0 on the most detailed rows. Selected or
 * in `having` of a query grouped with `rollup`, `cube` or `groupingSets`.
 */
export const grouping = <
  const Es extends readonly [Expr<unknown, string>, ...Array<Expr<unknown, string>>],
>(
  ...es: Es
): NoInfer<Aggregate<number, Tables<Es> | PostgresOnly>> =>
  // SAFETY: `GROUPING` decodes to an integer, never NULL.
  make(raw("GROUPING(", ...list(es), ")"), SqlInt, false) as never;

// ---------------------------------------------------------------------------
// MERGE
// ---------------------------------------------------------------------------

const MergeActions = Schema.Literals(["INSERT", "UPDATE", "DELETE"]);

/**
 * `merge_action()` (Postgres 17+): in a MERGE's `returning`, which action
 * made the row. Only a MERGE's `returning` accepts it.
 *
 *     db.mergeInto(stock).using(...).whenMatched().delete().returning({
 *       id: stock.id,
 *       action: Postgres.mergeAction(),
 *     })
 */
export const mergeAction = (): Expr<"INSERT" | "UPDATE" | "DELETE", MergeAction | PostgresOnly> =>
  make(raw("merge_action()"), MergeActions, false);

// ---------------------------------------------------------------------------
// TABLESAMPLE
// ---------------------------------------------------------------------------

/** A Postgres table: not a SQLite or portable one. */
type PostgresTable<T extends Table.AnyTable> =
  "postgres" extends Table.Dialects<T>
    ? "sqlite" extends Table.Dialects<T>
      ? { readonly "TABLESAMPLE is Postgres only": never }
      : unknown
    : { readonly "TABLESAMPLE is Postgres only": never };

/** `TABLESAMPLE`'s options. */
export interface TableSampleOptions {
  /** `REPEATABLE (seed)`: the same sample each time, while the table is unchanged. */
  readonly repeatable?: number;
}

/**
 * `table TABLESAMPLE BERNOULLI (percent)` (or `SYSTEM`): a random sample of
 * about `percent`% of a table's rows, used in FROM or a join in place of
 * the table. `bernoulli` picks each row; `system`, each page of rows, which
 * is faster and less random.
 *
 *     const some = Postgres.tableSample(events, "bernoulli", 1, { repeatable: 42 })
 *     db.select({ n: count() }).from(some)
 */
export const tableSample = <T extends Table.AnyTable>(
  table: T & PostgresTable<T>,
  method: "bernoulli" | "system",
  percent: number,
  options?: TableSampleOptions,
): T => {
  const metaResult = Table.meta(table);
  const real = Table.qualifiedName(table);
  const node: SubqueryNode = {
    _tag: "Subquery",
    render: (compiler) => {
      let sql =
        (metaResult.namespace ? `${compiler.quote(metaResult.namespace)}.` : "") +
        compiler.quote(metaResult.sqlName);
      if (metaResult.name !== metaResult.sqlName) sql += ` AS ${compiler.quote(metaResult.name)}`;
      sql += ` TABLESAMPLE ${method.toUpperCase()} (${compiler.node(param(percent, Schema.Finite))})`;
      if (options?.repeatable !== undefined)
        sql += ` REPEATABLE (${compiler.node(param(options.repeatable, Schema.Finite))})`;
      return sql;
    },
    sources: [real],
  };
  return {
    ...table,
    [Table.TableTypeId]: { ...metaResult, source: variant({ postgres: node }) },
  };
};

// ---------------------------------------------------------------------------
// Arrays
// ---------------------------------------------------------------------------

/** An array's element type, its NULL aside. */
type Element<A> = NonNull<A> extends ReadonlyArray<infer E> ? E : never;

/** The element codec of an array codec (through a nullable one), or `Unknown`. */
const elementCodec = (codec: AnyCodec): AnyCodec => {
  const schema = nonNull(codec);
  // SAFETY: array schemas keep their element in `value` and unions their members in `members`;
  // reading an absent one is `undefined`.
  const currentSchema = schema as {
    readonly value?: AnyCodec;
    readonly members?: ReadonlyArray<AnyCodec>;
  };
  if (currentSchema.value && schema.ast._tag === "Arrays") return currentSchema.value;
  return Option.getOrElse(
    Array.findFirst(currentSchema.members ?? [], (anyCodec) => {
      const elementCodecResult = elementCodec(anyCodec);
      return elementCodecResult !== Schema.Unknown
        ? Option.some(elementCodecResult)
        : Option.none();
    }),
    (): AnyCodec => Schema.Unknown,
  );
};

/**
 * `ARRAY[a, b, ...]`: an array of the expressions' values (of one type).
 *
 *     Postgres.array(posts.title, posts.slug)
 */
export const array = <
  const Es extends readonly [Expr<unknown, string>, ...Array<Expr<unknown, string>>],
>(
  ...es: Es
): Result<ReadonlyArray<Es[number] extends Expr<infer T, any> ? T : never>, Tables<Es>> =>
  make(raw("ARRAY[", ...list(es), "]"), Schema.Array(es[0].schema), false);

/**
 * `array[index]`: the element at `index`, counting from 1 as Postgres does.
 * NULL past either end.
 */
export const at = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const I extends Arg<number>,
>(
  arr: Expr<A, L>,
  index: I,
): Result<Option.Option<Element<A>>, L | ArgTables<I>> =>
  make(raw("(", arr.node, ")[", arg(index, SqlInt), "]"), nullable(elementCodec(arr.schema)));

/**
 * `array[from:to]`: the elements from `from` to `to` (inclusive, from 1);
 * either end may be left open with `undefined`.
 */
export const slice = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const F extends Arg<number> = never,
  const T extends Arg<number> = never,
>(
  arr: Expr<A, L>,
  from?: F,
  to?: T,
): Result<A, L | ArgTables<F> | ArgTables<T>> =>
  make(
    raw(
      "(",
      arr.node,
      ")[",
      ...(from === undefined ? [] : [arg(from, SqlInt)]),
      ":",
      ...(to === undefined ? [] : [arg(to, SqlInt)]),
      "]",
    ),
    arr.schema,
  );

/**
 * `array_length(array, dimension)`: its length along `dimension` (1 by
 * default). NULL for an empty array, as Postgres has it.
 */
export const arrayLength = <A extends OrNullable<ReadonlyArray<unknown>>, L extends string>(
  arr: Expr<A, L>,
  dimension = 1,
): Result<Option.Option<number>, L> =>
  make(call("array_length", [arr.node, param(dimension, SqlInt)]), nullable(SqlInt));

/** `cardinality(array)`: how many elements it has in all, 0 when empty. */
export const cardinality = <A extends OrNullable<ReadonlyArray<unknown>>, L extends string>(
  arr: Expr<A, L>,
): Result<Nullable<A, number>, L> => make(call("cardinality", [arr.node]), int(arr));

/** `array_position(array, value)`: the first index of `value` (from 1), or NULL. */
export const arrayPosition = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const V extends Arg<NoInfer<Element<A>>>,
>(
  arr: Expr<A, L>,
  value: V,
): Result<Option.Option<number>, L | ArgTables<V>> =>
  make(call("array_position", [arr.node, arg(value, elementCodec(arr.schema))]), nullable(SqlInt));

/** `array_append(array, value)`: `array` with `value` added at the end. */
export const arrayAppend = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const V extends Arg<NoInfer<Element<A>>>,
>(
  arr: Expr<A, L>,
  value: V,
): Result<ReadonlyArray<Element<A>>, L | ArgTables<V>> =>
  make(
    call("array_append", [arr.node, arg(value, elementCodec(arr.schema))]),
    Schema.Array(elementCodec(arr.schema)),
    false,
  );

/** `array_prepend(value, array)`: `array` with `value` added at the start. */
export const arrayPrepend = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const V extends Arg<NoInfer<Element<A>>>,
>(
  value: V,
  arr: Expr<A, L>,
): Result<ReadonlyArray<Element<A>>, L | ArgTables<V>> =>
  make(
    call("array_prepend", [arg(value, elementCodec(arr.schema)), arr.node]),
    Schema.Array(elementCodec(arr.schema)),
    false,
  );

/** `array_cat(a, b)`: `a`'s elements, then `b`'s. */
export const arrayCat = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  B extends OrNullable<ReadonlyArray<NoInfer<Element<A>>>>,
  L2 extends string,
>(
  firstExpr: Expr<A, L>,
  secondExpr: Expr<B, L2>,
): Result<Nullable<A & B, ReadonlyArray<Element<A>>>, L | L2> =>
  make(
    call("array_cat", [firstExpr.node, secondExpr.node]),
    nullable(Schema.Array(elementCodec(firstExpr.schema))),
  );

/** `array_remove(array, value)`: `array` without the elements equal to `value`. */
export const arrayRemove = <
  A extends OrNullable<ReadonlyArray<unknown>>,
  L extends string,
  const V extends Arg<NoInfer<Element<A>>>,
>(
  arr: Expr<A, L>,
  value: V,
): Result<A, L | ArgTables<V>> =>
  make(call("array_remove", [arr.node, arg(value, elementCodec(arr.schema))]), arr.schema);

/**
 * `array_to_string(array, separator, nullString)`: the elements joined
 * with `separator`; NULL elements are left out unless `nullString` is given.
 */
export const arrayToString = <A extends OrNullable<ReadonlyArray<unknown>>, L extends string>(
  arr: Expr<A, L>,
  separator: string,
  nullString?: string,
): Result<Nullable<A, string>, L> =>
  make(
    call("array_to_string", [
      arr.node,
      param(separator, Schema.String),
      ...(nullString === undefined ? [] : [param(nullString, Schema.String)]),
    ]),
    text(arr, separator, nullString),
  );

// ---------------------------------------------------------------------------
// Ranges and multiranges
// ---------------------------------------------------------------------------

/** A range-valued expression, selected as text (which every driver returns alike). */
const rangeValued = (node: Node, schema: AnyCodec): any => ({
  ...make(node, schema),
  selectNode: raw("CAST(", node, " AS text)"),
});

/** A range or multirange value. */
type AnyRange = Range.Range<any> | Range.Multirange<any>;

/** The element type of a range or multirange type (NULL aside). */
type RangeElement<R> =
  R extends Option.Option<infer A>
    ? RangeElement<A>
    : R extends ReadonlyArray<infer X>
      ? RangeElement<X>
      : R extends Range.Bounded<infer T>
        ? T
        : never;

/** A range or multirange over `E`: an expression, or a value. */
type RangeArg<E> =
  | Expr<OrNullable<Range.Range<E> | Range.Multirange<E>>, string>
  | Range.Range<E>
  | Range.Multirange<E>;

/** An element of `E`, or a range or multirange over it. */
type ElementOrRange<E> = Arg<E> | RangeArg<E>;

const rangeInfo = (expr: Expr<unknown, string>, fn: string): Range.RangeInfo => {
  const info = Range.infoOf(expr.schema);
  if (Option.isNone(info))
    throw new DeclarationError({
      message: `Postgres.${fn} needs a range or multirange column or expression`,
    });
  return info.value;
};

/** A range or multirange value, cast to its type; an expression as is. */
const rangeOperand = (info: Range.RangeInfo, item: unknown): Node => {
  if (isExpr(item)) return item.node;
  if (globalThis.Array.isArray(item)) {
    return raw("CAST(", param(item, info.multirangeCodec), ` AS ${info.multirangeType})`);
  }
  return raw("CAST(", param(item, info.rangeCodec), ` AS ${info.base})`);
};

/** An element, a range or a multirange, cast to its type; an expression as is. */
const elementOrRange = (info: Range.RangeInfo, item: unknown): Node => {
  if (isExpr(item) || globalThis.Array.isArray(item) || Range.isRange(item))
    return rangeOperand(info, item);
  return raw("CAST(", param(item, info.elementCodec), ` AS ${info.element})`);
};

const rangeTest =
  (op: string, name: string) =>
  <
    R extends OrNullable<AnyRange>,
    L extends string,
    const X extends RangeArg<NoInfer<RangeElement<R>>>,
  >(
    expr: Expr<R, L>,
    value: X,
  ): Result<Nullable<R | ArgType<X>, boolean>, L | ArgTables<X>> =>
    make(
      raw("(", expr.node, ` ${op} `, rangeOperand(rangeInfo(expr, name), value), ")"),
      resultOf(SqlBoolean, expr, value),
    );

/**
 * `range @> x`: the range (or multirange) contains the element, range or
 * multirange `item`.
 *
 *     where(Postgres.rangeContains(bookings.during, now))
 */
export const rangeContains = <
  R extends OrNullable<AnyRange>,
  L extends string,
  const X extends ElementOrRange<NoInfer<RangeElement<R>>>,
>(
  range: Expr<R, L>,
  item: X,
): Result<Nullable<R | ArgType<X>, boolean>, L | ArgTables<X>> =>
  make(
    raw("(", range.node, " @> ", elementOrRange(rangeInfo(range, "rangeContains"), item), ")"),
    resultOf(SqlBoolean, range, item),
  );

/** `x <@ range`: the element, range or multirange `item` is inside the range. */
export const rangeContainedBy = <
  R extends OrNullable<AnyRange>,
  L extends string,
  const X extends ElementOrRange<NoInfer<RangeElement<R>>>,
>(
  item: X,
  range: Expr<R, L>,
): Result<Nullable<R | ArgType<X>, boolean>, L | ArgTables<X>> =>
  make(
    raw("(", elementOrRange(rangeInfo(range, "rangeContainedBy"), item), " <@ ", range.node, ")"),
    resultOf(SqlBoolean, range, item),
  );

/** `a && b`: the ranges share a point. */
export const rangeOverlaps = rangeTest("&&", "rangeOverlaps");
/** `a -|- b`: the ranges touch without overlapping. */
export const rangeAdjacent = rangeTest("-|-", "rangeAdjacent");
/** `a << b`: `a` is wholly before `b`. */
export const rangeBefore = rangeTest("<<", "rangeBefore");
/** `a >> b`: `a` is wholly after `b`. */
export const rangeAfter = rangeTest(">>", "rangeAfter");
/** `a &< b`: `a` does not extend past `b`'s upper end. */
export const rangeNotAfter = rangeTest("&<", "rangeNotAfter");
/** `a &> b`: `a` does not extend before `b`'s lower end. */
export const rangeNotBefore = rangeTest("&>", "rangeNotBefore");

const rangeSet =
  (op: string, name: string) =>
  <
    R extends OrNullable<AnyRange>,
    L extends string,
    const X extends RangeArg<NoInfer<RangeElement<R>>>,
  >(
    expr: Expr<R, L>,
    value: X,
  ): Result<Nullable<R | ArgType<X>, NonNull<R>>, L | ArgTables<X>> =>
    rangeValued(
      raw("(", expr.node, ` ${op} `, rangeOperand(rangeInfo(expr, name), value), ")"),
      resultOf(nonNull(expr.schema), expr, value),
    );

/** `a + b`: the union of the ranges (an error if they don't touch; multiranges always). */
export const rangeUnion = rangeSet("+", "rangeUnion");
/** `a * b`: the intersection of the ranges. */
export const rangeIntersection = rangeSet("*", "rangeIntersection");
/** `a - b`: `a` without `b` (an error if that splits a range; multiranges never). */
export const rangeDifference = rangeSet("-", "rangeDifference");

const bound =
  (fn: string) =>
  <R extends OrNullable<AnyRange>, L extends string>(
    range: Expr<R, L>,
  ): Result<Option.Option<RangeElement<R>>, L> => {
    const info = rangeInfo(range, fn);
    return make(raw(`CAST(${fn}(`, range.node, ") AS text)"), nullable(info.elementCodec));
  };

/** `lower(range)`: the lower bound, NULL when unbounded or empty. */
export const rangeLower = bound("lower");
/** `upper(range)`: the upper bound, NULL when unbounded or empty. */
export const rangeUpper = bound("upper");

const rangeFlag =
  (fn: string) =>
  <R extends OrNullable<AnyRange>, L extends string>(
    range: Expr<R, L>,
  ): Result<Nullable<R, boolean>, L> =>
    make(call(fn, [range.node]), resultOf(SqlBoolean, range));

/** `isempty(range)`. */
export const rangeIsEmpty = rangeFlag("isempty");
/** `lower_inc(range)`: the lower bound is inclusive. */
export const rangeLowerInc = rangeFlag("lower_inc");
/** `upper_inc(range)`: the upper bound is inclusive. */
export const rangeUpperInc = rangeFlag("upper_inc");
/** `lower_inf(range)`: no lower bound. */
export const rangeLowerInf = rangeFlag("lower_inf");
/** `upper_inf(range)`: no upper bound. */
export const rangeUpperInf = rangeFlag("upper_inf");

/** `range_merge(...)`: the smallest range holding both ranges, or every range of a multirange. */
export const rangeMerge = <
  R extends OrNullable<AnyRange>,
  L extends string,
  const X extends RangeArg<NoInfer<RangeElement<R>>> = never,
>(
  expr: Expr<R, L>,
  value?: X,
): Result<Nullable<R | ArgType<X>, Range.Range<RangeElement<R>>>, L | ArgTables<X>> => {
  const info = rangeInfo(expr, "rangeMerge");
  return rangeValued(
    call("range_merge", value === undefined ? [expr.node] : [expr.node, rangeOperand(info, value)]),
    resultOf(info.rangeCodec, expr, value),
  );
};

/**
 * A range from its bounds: `int4range(lower, upper, '[)')`. An
 * `Option.none()` bound is unbounded.
 *
 *     Postgres.range("daterange", bookings.from, bookings.until, "[]")
 */
export const range = <
  const T extends Range.RangeType,
  const Lo extends Arg<Range.ElementOf<T>> | Option.Option<Range.ElementOf<T>>,
  const Hi extends Arg<Range.ElementOf<T>> | Option.Option<Range.ElementOf<T>>,
>(
  type: T,
  lower: Lo,
  upper: Hi,
  bounds: Range.Bounds = "[)",
): Result<Range.Range<Range.ElementOf<T>>, ArgTables<Lo> | ArgTables<Hi>> => {
  const element = Range.elementCodec(type);
  const info = { element: Range.elementSqlType(type) };
  const renderBound = (item: unknown): Node =>
    Option.isOption(item)
      ? Option.match(item, {
          onNone: () => raw(`CAST(NULL AS ${info.element})`),
          onSome: renderBound,
        })
      : isExpr(item)
        ? item.node
        : raw("CAST(", param(item, element), ` AS ${info.element})`);
  return rangeValued(
    call(type, [renderBound(lower), renderBound(upper), param(bounds, Schema.String)]),
    Range.rangeCodec(type),
  );
};

// ---------------------------------------------------------------------------
// Sequences
// ---------------------------------------------------------------------------

/** int8 as `bigint`, whether the driver gives a string, a number or a bigint. */
const Int8: AnyCodec = Schema.Union([Schema.BigInt, Schema.BigIntFromString, BigIntFromInt]);

const sequenceCall = (name: string, sequence: Sequence.Sequence, ...rest: ReadonlyArray<Node>) =>
  call(name, [raw(Sequence.regclass(sequence)), ...rest]);

/** `nextval('sequence')`: advances the sequence and returns its new value. */
export const nextval = (sequence: Sequence.Sequence): Result<bigint, never> =>
  make(sequenceCall("nextval", sequence), Int8);

/** `currval('sequence')`: the value `nextval` last gave in this session (an error before one). */
export const currval = (sequence: Sequence.Sequence): Result<bigint, never> =>
  make(sequenceCall("currval", sequence), Int8);

/** `lastval()`: the value `nextval` last gave in this session, of any sequence. */
export const lastval = (): Result<bigint, never> => make(raw("lastval()"), Int8);

/**
 * `setval('sequence', value, isCalled)`: sets the sequence's value and
 * returns it. With `isCalled: false`, the next `nextval` returns `value`
 * itself; by default it returns the value after.
 */
export const setval = <L extends string = never>(
  sequence: Sequence.Sequence,
  value: number | bigint | Expr<number | bigint, L>,
  isCalled?: boolean,
): Result<bigint, L> =>
  make(
    sequenceCall(
      "setval",
      sequence,
      isExpr(value) ? value.node : raw("CAST(", param(String(value), Schema.String), " AS bigint)"),
      ...(isCalled === undefined ? [] : [raw(isCalled ? "true" : "false")]),
    ),
    Int8,
  );

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/**
 * `current_setting(name, missing_ok)`: a configuration parameter, or a
 * custom one set per session or transaction (`app.user_id`). Row-level
 * security policies use it to read who is asking. Without `missingOk`, an
 * unset custom parameter is an error; with it, `NULL`.
 */
export const currentSetting = (
  name: string,
  missingOk = true,
): Result<Option.Option<string>, never> =>
  make(
    call("current_setting", [param(name, Schema.String), raw(missingOk ? "true" : "false")]),
    nullable(Schema.String),
  );

/**
 * `set_config(name, value, is_local)`: sets a parameter and returns it. It
 * lasts until the end of the transaction (like `SET LOCAL`); `session: true`
 * keeps it for the rest of the session instead, which on a pooled
 * connection outlives the request that set it. For the identity row-level
 * security policies read, use `withSettings`.
 */
export const setConfig = <L extends string = never>(
  name: string,
  value: string | Expr<string, L>,
  options?: { readonly session?: boolean },
): Result<string, L> =>
  make(
    call("set_config", [
      param(name, Schema.String),
      isExpr(value) ? value.node : param(value, Schema.String),
      raw(options?.session === true ? "false" : "true"),
    ]),
    Schema.String,
  );

/**
 * Run `effect` in a transaction with configuration parameters set for that
 * transaction only (`set_config(name, value, true)`, as `SET LOCAL`): the
 * way to tell row-level security policies who is asking.
 *
 *     Postgres.withSettings(db.select().from(notes), { "app.user": userId })
 *
 * Inside `db.transaction` it joins that transaction, and the settings last
 * until it ends.
 */
export const withSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  settings: Readonly<globalThis.Record<string, string>>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  withLocalSettings(effect, Record.toEntries(settings));

/** `current_user`: the role the query runs as (after `SET ROLE`). */
export const currentUser = (): Result<string, never> => make(raw("current_user"), Schema.String);

/** `session_user`: the role that connected. */
export const sessionUser = (): Result<string, never> => make(raw("session_user"), Schema.String);
