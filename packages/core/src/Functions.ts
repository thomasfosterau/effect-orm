/**
 * Typed SQL functions that both SQLite and Postgres have, rendered for each
 * where their SQL differs. Functions only one dialect has live in that
 * dialect's package (`Postgres` in the pg package, `Sqlite` in the sqlite
 * one) and carry its marker (see `Dialect.PostgresOnly`). The core package
 * exports these flat, like `eq` and `count`.
 *
 * Results are NULL when an argument is, as in SQL: `lower(users.bio)`
 * is an `Expr<Option<string>, "users">` when `bio` is nullable.
 *
 *     db.select({ initial: upper(substr(users.name, 1, 1)) }).from(users)
 */
import type * as DateTime from "effect/DateTime";
import * as Array from "effect/Array";
import * as Schema from "effect/Schema";
import {
  type AnyCodec,
  type Expr,
  isExpr,
  make,
  type Node,
  type NullableIf,
  type OrNullable,
  orBigInt,
  param,
  raw,
  resultOf,
  SqlInt,
  SqlNumber,
  variant,
} from "./Expr.ts";
import { type CollationRef, collationSql } from "./Column.ts";

/** An argument after the first: an expression, or a plain value. */
export type Arg<T> = Expr<OrNullable<T>, string> | T;

/** `R`, or `Option<R>` when any of `Ts` can be NULL. */
export type Nullable<Ts, R> = NullableIf<Ts, R>;

/**
 * A function's result. `NoInfer`, so that inside `select({...})` TypeScript
 * does not infer an argument's type parameters from the expected result
 * (a left-out optional argument would otherwise pick up every table).
 */
export type Result<T, L extends string> = NoInfer<Expr<T, L>>;

/** The type of an argument: an expression's, or the plain value's. */
type ArgType<A> = A extends Expr<infer T, any> ? T : A;

/** The tables of the expressions among `A`. */
type ArgTables<A> = A extends Expr<any, infer L> ? L : never;

/** Results are NULL when an argument is, so their codecs follow the arguments'. */
const text = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(Schema.String, ...args);
const int = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlInt, ...args);
const number = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlNumber, ...args);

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

type Str = OrNullable<string>;

/**
 * `expr COLLATE collation`: compare or sort a string by another collation.
 * A string names a built-in one (`"C"` on Postgres, `"NOCASE"` on SQLite);
 * a declared `Pg.Collation` gives its own name.
 *
 *     db.select().from(users).orderBy(asc(collate(users.name, "C")))
 */
export const collate = <T extends Str, L extends string>(
  expr: Expr<T, L>,
  collation: string | CollationRef,
): Result<T, L> => make(raw("(", expr.node, ` COLLATE ${collationSql(collation)})`), expr.schema);

const text1 =
  (name: string) =>
  <T extends Str, L extends string>(expr: Expr<T, L>): Result<Nullable<T, string>, L> =>
    make(call(name, [expr.node]), text(expr));

export const lower = text1("lower");
export const upper = text1("upper");

/** The number of characters (not bytes). */
export const length = <T extends Str, L extends string>(
  expr: Expr<T, L>,
): Result<Nullable<T, number>, L> => make(call("length", [expr.node]), int(expr));

const trimmer =
  (name: string) =>
  <T extends Str, L extends string, const C extends Arg<string> = never>(
    expr: Expr<T, L>,
    characters?: C,
  ): Result<Nullable<T | ArgType<C>, string>, L | ArgTables<C>> =>
    make(
      call(
        name,
        characters === undefined ? [expr.node] : [expr.node, arg(characters, Schema.String)],
      ),
      text(expr, characters),
    );

/** Removes spaces (or any of `characters`) from both ends. */
export const trim = trimmer("trim");
/** Removes spaces (or any of `characters`) from the start. */
export const ltrim = trimmer("ltrim");
/** Removes spaces (or any of `characters`) from the end. */
export const rtrim = trimmer("rtrim");

/**
 * `length` characters from position `start`, counted from 1. Without
 * `length`, the rest of the string.
 */
export const substr = <
  T extends Str,
  L extends string,
  const S extends Arg<number>,
  const N extends Arg<number> = never,
>(
  expr: Expr<T, L>,
  start: S,
  len?: N,
): Result<Nullable<T | ArgType<S> | ArgType<N>, string>, L | ArgTables<S> | ArgTables<N>> =>
  make(
    call(
      "substr",
      len === undefined
        ? [expr.node, arg(start, Schema.Int)]
        : [expr.node, arg(start, Schema.Int), arg(len, Schema.Int)],
    ),
    text(expr, start, len),
  );

/** Every occurrence of `from` replaced with `to`. */
export const replace = <
  T extends Str,
  L extends string,
  const F extends Arg<string>,
  const R extends Arg<string>,
>(
  expr: Expr<T, L>,
  from: F,
  to: R,
): Result<Nullable<T | ArgType<F> | ArgType<R>, string>, L | ArgTables<F> | ArgTables<R>> =>
  make(
    call("replace", [expr.node, arg(from, Schema.String), arg(to, Schema.String)]),
    text(expr, from, to),
  );

/**
 * The position of the first `search` in `expr`, counted from 1, or 0 when it
 * does not occur: Postgres `strpos`, SQLite `instr`.
 */
export const position = <T extends Str, L extends string, const F extends Arg<string>>(
  expr: Expr<T, L>,
  search: F,
): Result<Nullable<T | ArgType<F>, number>, L | ArgTables<F>> => {
  const args = [expr.node, arg(search, Schema.String)];
  return make(
    variant({ postgres: call("strpos", args), sqlite: call("instr", args) }),
    int(expr, search),
  );
};

/** The first `value` characters. */
export const left = <T extends Str, L extends string, const N extends Arg<number>>(
  expr: Expr<T, L>,
  value: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> => {
  const count = arg(value, Schema.Int);
  return make(
    variant({
      postgres: call("left", [expr.node, count]),
      sqlite: call("substr", [expr.node, raw("1"), count]),
    }),
    text(expr, value),
  );
};

/** The last `value` characters. */
export const right = <T extends Str, L extends string, const N extends Arg<number>>(
  expr: Expr<T, L>,
  value: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> => {
  const count = arg(value, Schema.Int);
  return make(
    variant({
      postgres: call("right", [expr.node, count]),
      // substr counts a negative start from the end, and treats 0 as 1: start at length - n + 1.
      sqlite: raw("substr(", expr.node, ", max(length(", expr.node, ") - ", count, " + 1, 1))"),
    }),
    text(expr, value),
  );
};

/**
 * `a || b || ...`: the strings joined. NULL when any part is NULL (unlike
 * Postgres' `concat`, which skips NULLs: `coalesce` a part to keep the rest).
 */
export const concat = <
  T extends Str,
  L extends string,
  const Rest extends ReadonlyArray<Arg<string>>,
>(
  first: Expr<T, L>,
  ...rest: Rest
): Result<Nullable<T | ArgType<Rest[number]>, string>, L | ArgTables<Rest[number]>> => {
  const parts: globalThis.Array<string | Node> = ["(", first.node];
  Array.forEach(rest, (result) => {
    parts.push(" || ", arg(result, Schema.String));
  });
  parts.push(")");
  return make(raw(...parts), text(first, ...rest));
};

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

type Num = OrNullable<number>;

const math1 =
  (name: string) =>
  <T extends Num, L extends string>(expr: Expr<T, L>): Result<Nullable<T, number>, L> =>
    make(call(name, [expr.node]), number(expr));

export const abs = math1("abs");
/** The smallest integer not less than `x`. */
export const ceil = math1("ceil");
/** The largest integer not greater than `x`. */
export const floor = math1("floor");
/** `x` with its fraction dropped (towards zero). */
export const trunc = math1("trunc");
/** -1, 0 or 1. */
export const sign = math1("sign");
export const sqrt = math1("sqrt");
/** e to the power of `x`. */
export const exp = math1("exp");
/** The natural logarithm. */
export const ln = math1("ln");
export const log10 = math1("log10");

/**
 * `expr` rounded to `digits` decimal places (0 by default), halves away from
 * zero. On Postgres, `expr` is cast to `numeric`: `round` with digits needs
 * it, and `round` of a `double precision` rounds halves to even.
 */
export const round = <T extends Num, L extends string, const D extends Arg<number> = never>(
  expr: Expr<T, L>,
  digits?: D,
): Result<Nullable<T | ArgType<D>, number>, L | ArgTables<D>> => {
  if (digits === undefined)
    return make(
      variant({
        postgres: raw("round(CAST(", expr.node, " AS numeric))"),
        sqlite: call("round", [expr.node]),
      }),
      number(expr),
    );
  const node = arg(digits, Schema.Int);
  return make(
    variant({
      postgres: raw("round(CAST(", expr.node, " AS numeric), CAST(", node, " AS integer))"),
      sqlite: call("round", [expr.node, node]),
    }),
    number(expr, digits),
  );
};

const math2 =
  (render: (a: Node, b: Node) => Node) =>
  <T extends Num, L extends string, const Y extends Arg<number>>(
    expr: Expr<T, L>,
    value: Y,
  ): Result<Nullable<T | ArgType<Y>, number>, L | ArgTables<Y>> =>
    make(render(expr.node, arg(value, Schema.Finite)), number(expr, value));

/** `x` to the power `y`. */
export const power = math2((node, second) => call("power", [node, second]));

/**
 * The remainder of `x / y`, with the sign of `x`. On Postgres the operands
 * are cast to `numeric`, so reals work too.
 */
export const mod = math2((node, second) =>
  variant({
    postgres: raw("mod(CAST(", node, " AS numeric), CAST(", second, " AS numeric))"),
    sqlite: call("mod", [node, second]),
  }),
);

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/**
 * What `now()` decodes: a `Date` (Postgres drivers), milliseconds (SQLite),
 * or ISO 8601 text (Postgres, inside JSON).
 */
const Instant: AnyCodec = Schema.Union([
  Schema.DateTimeUtcFromDate,
  orBigInt(Schema.DateTimeUtcFromMillis),
  Schema.DateTimeUtcFromString,
]);

/**
 * The current time, as the dialects' timestamp columns store it: Postgres
 * `now()` (the transaction's start), SQLite milliseconds since the epoch
 * (`unixepoch('subsec')`, SQLite 3.42+), so it compares with
 * `Pg.Column.timestamp()` and `Sqlite.Column.timestamp()` columns.
 */
export const now = (): Expr<DateTime.Utc> =>
  make(
    variant({
      postgres: raw("now()"),
      sqlite: raw("CAST(unixepoch('subsec') * 1000 AS INTEGER)"),
    }),
    Instant,
  );
