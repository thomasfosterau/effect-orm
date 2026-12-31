/**
 * SQL functions and operators only SQLite has. Each carries
 * `Dialect.SqliteOnly`, so a query over Postgres or portable tables that uses
 * one is a type error. Functions both dialects have are exported flat from
 * the core package (`lower`, `round`, `now`...); functions of loadable
 * extensions live in their modules (`MathFunctions`, `Sqlean`...).
 *
 *     db.select({ day: Sqlite.date(events.at), n: count() })
 *       .from(events)
 *       .groupBy(Sqlite.date(events.at))
 */
import type * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import {
  type AnyCodec,
  type Expr,
  isExpr,
  make,
  type Node,
  param,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  type OrNullable,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import type { Arg, Nullable } from "@thomasfosterau/effect-orm/Functions";

/** A result: SQLite only. `NoInfer`, as in core's functions. */
type Result<T, L extends string> = NoInfer<Expr<T, L | SqliteOnly>>;

type ArgType<A> = A extends Expr<infer T, any> ? T : A;
type ArgTables<A> = A extends Expr<any, infer L> ? L : never;

type Str = OrNullable<string>;
type Instant = OrNullable<DateTime.Utc>;

/** Results are NULL when an argument is, so their codecs follow the arguments'. */
const text = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(Schema.String, ...args);
const int = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlInt, ...args);
const number = (...args: ReadonlyArray<unknown>): AnyCodec => resultOf(SqlNumber, ...args);

const arg = (value: unknown, schema: AnyCodec): Node =>
  isExpr(value) ? value.node : param(value, schema);

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: Array<string | Node> = [`${name}(`];
  args.forEach((node, index) => parts.push(...(index === 0 ? [node] : [", ", node])));
  parts.push(")");
  return raw(...parts);
};

// ---------------------------------------------------------------------------
// Time. `Sqlite.Column.timestamp()` stores milliseconds since the epoch; these
// take such a timestamp and pass it to SQLite's date functions as seconds.
// ---------------------------------------------------------------------------

/** `at` (milliseconds) as the arguments of SQLite's date functions. */
const timeArgs = (at: Expr<Instant, string>, modifiers: ReadonlyArray<string>): Array<Node> => [
  raw(at.node, " / 1000.0"),
  raw("'unixepoch'"),
  ...modifiers.map((modifier) => param(modifier, Schema.String)),
];

/**
 * `strftime(format, at)`: the timestamp formatted (`"%Y-%m-%d %H:%M"`), in
 * UTC, after any `modifiers` (`"start of month"`, `"+1 day"`, `"localtime"`).
 */
export const strftime = <T extends Instant, L extends string>(
  format: string,
  at: Expr<T, L>,
  ...modifiers: ReadonlyArray<string>
): Result<Nullable<T, string>, L> =>
  make(
    call("strftime", [param(format, Schema.String), ...timeArgs(at, modifiers)]),
    text(format, at, ...modifiers),
  );

const formatted =
  (name: string) =>
  <T extends Instant, L extends string>(
    at: Expr<T, L>,
    ...modifiers: ReadonlyArray<string>
  ): Result<Nullable<T, string>, L> =>
    make(call(name, timeArgs(at, modifiers)), text(at, ...modifiers));

/** `date(at)`: the UTC date, `YYYY-MM-DD`, after any `modifiers`. */
export const date = formatted("date");
/** `time(at)`: the UTC time, `HH:MM:SS`, after any `modifiers`. */
export const time = formatted("time");
/** `datetime(at)`: `YYYY-MM-DD HH:MM:SS` in UTC, after any `modifiers`. */
export const datetime = formatted("datetime");

/** `julianday(at)`: the Julian day number, with the time as its fraction. */
export const julianday = <T extends Instant, L extends string>(
  at: Expr<T, L>,
  ...modifiers: ReadonlyArray<string>
): Result<Nullable<T, number>, L> =>
  make(call("julianday", timeArgs(at, modifiers)), number(at, ...modifiers));

// ---------------------------------------------------------------------------
// Strings and values
// ---------------------------------------------------------------------------

/** `printf(format, ...args)`: C-style formatting (`"%05.2f"`). */
export const printf = <const A extends ReadonlyArray<Arg<unknown>>>(
  format: string,
  ...args: A
): Result<string, ArgTables<A[number]>> =>
  make(
    call("printf", [
      param(format, Schema.String),
      // SAFETY: widens the codec to the untyped one parameters take; a value binds as it is.
      ...args.map((value) =>
        isExpr(value) ? value.node : param(value, Schema.Unknown as AnyCodec),
      ),
    ]),
    Schema.String,
  );

/** `s GLOB pattern`: a case-sensitive match with Unix wildcards (`*`, `?`, `[...]`). */
export const glob = <T extends Str, L extends string, const P extends Arg<string>>(
  expr: Expr<T, L>,
  pattern: P,
): Result<Nullable<T | ArgType<P>, boolean>, L | ArgTables<P>> =>
  make(
    raw("(", expr.node, " GLOB ", arg(pattern, Schema.String), ")"),
    resultOf(SqlBoolean, expr, pattern),
  );

/** `hex(x)`: the upper-case hex of a blob, or of a value's text. */
export const hex = <T, L extends string>(expr: Expr<T, L>): Result<Nullable<T, string>, L> =>
  make(call("hex", [expr.node]), text(expr));

/** `quote(x)`: the value as an SQL literal. */
export const quote = <T, L extends string>(expr: Expr<T, L>): Result<string, L> =>
  make(call("quote", [expr.node]), Schema.String);

/** `typeof(x)`: the storage class of a value. */
export const typeOf = <T, L extends string>(
  expr: Expr<T, L>,
): Result<"null" | "integer" | "real" | "text" | "blob", L> =>
  make(call("typeof", [expr.node]), Schema.Literals(["null", "integer", "real", "text", "blob"]));

/** `unicode(s)`: the code point of the first character. */
export const unicode = <T extends Str, L extends string>(
  expr: Expr<T, L>,
): Result<Nullable<T, number>, L> => make(call("unicode", [expr.node]), int(expr));

/** `randomblob(n)`: `n` random bytes. */
export const randomblob = (count: number): Result<Uint8Array, never> =>
  // SAFETY: widens `Uint8Array`'s schema to the untyped codec expressions take.
  make(call("randomblob", [param(count, SqlInt)]), Schema.Uint8Array as AnyCodec);

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

/** `changes()`: the rows the last INSERT, UPDATE or DELETE changed. */
export const changes = (): Result<number, never> => make(raw("changes()"), SqlInt);

/** `total_changes()`: the rows changed since the connection opened. */
export const totalChanges = (): Result<number, never> => make(raw("total_changes()"), SqlInt);

/** `last_insert_rowid()`: the rowid of the connection's last INSERT. */
export const lastInsertRowid = (): Result<number, never> =>
  make(raw("last_insert_rowid()"), SqlInt);

/** `sqlite_version()`. */
export const version = (): Result<string, never> => make(raw("sqlite_version()"), Schema.String);
