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

const arg = (a: unknown, schema: AnyCodec): Node => (isExpr(a) ? a.node : param(a, schema));

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args.forEach((a, i) => parts.push(...(i === 0 ? [a] : [", ", a])));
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
  s: Expr<T, L>,
  collation: string | CollationRef,
): Result<T, L> => make(raw("(", s.node, ` COLLATE ${collationSql(collation)})`), s.schema);

const text1 =
  (name: string) =>
  <T extends Str, L extends string>(s: Expr<T, L>): Result<Nullable<T, string>, L> =>
    make(call(name, [s.node]), text(s));

export const lower = text1("lower");
export const upper = text1("upper");

/** The number of characters (not bytes). */
export const length = <T extends Str, L extends string>(
  s: Expr<T, L>,
): Result<Nullable<T, number>, L> => make(call("length", [s.node]), int(s));

const trimmer =
  (name: string) =>
  <T extends Str, L extends string, const C extends Arg<string> = never>(
    s: Expr<T, L>,
    characters?: C,
  ): Result<Nullable<T | ArgType<C>, string>, L | ArgTables<C>> =>
    make(
      call(name, characters === undefined ? [s.node] : [s.node, arg(characters, Schema.String)]),
      text(s, characters),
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
  s: Expr<T, L>,
  start: S,
  len?: N,
): Result<Nullable<T | ArgType<S> | ArgType<N>, string>, L | ArgTables<S> | ArgTables<N>> =>
  make(
    call(
      "substr",
      len === undefined
        ? [s.node, arg(start, Schema.Int)]
        : [s.node, arg(start, Schema.Int), arg(len, Schema.Int)],
    ),
    text(s, start, len),
  );

/** Every occurrence of `from` replaced with `to`. */
export const replace = <
  T extends Str,
  L extends string,
  const F extends Arg<string>,
  const R extends Arg<string>,
>(
  s: Expr<T, L>,
  from: F,
  to: R,
): Result<Nullable<T | ArgType<F> | ArgType<R>, string>, L | ArgTables<F> | ArgTables<R>> =>
  make(
    call("replace", [s.node, arg(from, Schema.String), arg(to, Schema.String)]),
    text(s, from, to),
  );

/**
 * The position of the first `search` in `s`, counted from 1, or 0 when it
 * does not occur: Postgres `strpos`, SQLite `instr`.
 */
export const position = <T extends Str, L extends string, const F extends Arg<string>>(
  s: Expr<T, L>,
  search: F,
): Result<Nullable<T | ArgType<F>, number>, L | ArgTables<F>> => {
  const args = [s.node, arg(search, Schema.String)];
  return make(
    variant({ postgres: call("strpos", args), sqlite: call("instr", args) }),
    int(s, search),
  );
};

/** The first `n` characters. */
export const left = <T extends Str, L extends string, const N extends Arg<number>>(
  s: Expr<T, L>,
  n: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> => {
  const count = arg(n, Schema.Int);
  return make(
    variant({
      postgres: call("left", [s.node, count]),
      sqlite: call("substr", [s.node, raw("1"), count]),
    }),
    text(s, n),
  );
};

/** The last `n` characters. */
export const right = <T extends Str, L extends string, const N extends Arg<number>>(
  s: Expr<T, L>,
  n: N,
): Result<Nullable<T | ArgType<N>, string>, L | ArgTables<N>> => {
  const count = arg(n, Schema.Int);
  return make(
    variant({
      postgres: call("right", [s.node, count]),
      // substr counts a negative start from the end, and treats 0 as 1: start at length - n + 1.
      sqlite: raw("substr(", s.node, ", max(length(", s.node, ") - ", count, " + 1, 1))"),
    }),
    text(s, n),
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
  Array.forEach(rest, (r) => {
    parts.push(" || ", arg(r, Schema.String));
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
  <T extends Num, L extends string>(x: Expr<T, L>): Result<Nullable<T, number>, L> =>
    make(call(name, [x.node]), number(x));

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
 * `x` rounded to `digits` decimal places (0 by default), halves away from
 * zero. On Postgres, `x` is cast to `numeric`: `round` with digits needs
 * it, and `round` of a `double precision` rounds halves to even.
 */
export const round = <T extends Num, L extends string, const D extends Arg<number> = never>(
  x: Expr<T, L>,
  digits?: D,
): Result<Nullable<T | ArgType<D>, number>, L | ArgTables<D>> => {
  if (digits === undefined)
    return make(
      variant({
        postgres: raw("round(CAST(", x.node, " AS numeric))"),
        sqlite: call("round", [x.node]),
      }),
      number(x),
    );
  const d = arg(digits, Schema.Int);
  return make(
    variant({
      postgres: raw("round(CAST(", x.node, " AS numeric), CAST(", d, " AS integer))"),
      sqlite: call("round", [x.node, d]),
    }),
    number(x, digits),
  );
};

const math2 =
  (render: (a: Node, b: Node) => Node) =>
  <T extends Num, L extends string, const Y extends Arg<number>>(
    x: Expr<T, L>,
    y: Y,
  ): Result<Nullable<T | ArgType<Y>, number>, L | ArgTables<Y>> =>
    make(render(x.node, arg(y, Schema.Finite)), number(x, y));

/** `x` to the power `y`. */
export const power = math2((a, b) => call("power", [a, b]));

/**
 * The remainder of `x / y`, with the sign of `x`. On Postgres the operands
 * are cast to `numeric`, so reals work too.
 */
export const mod = math2((a, b) =>
  variant({
    postgres: raw("mod(CAST(", a, " AS numeric), CAST(", b, " AS numeric))"),
    sqlite: call("mod", [a, b]),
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
