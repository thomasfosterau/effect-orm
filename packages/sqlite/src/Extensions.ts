/**
 * Typed values for well-known SQLite extensions without tables or columns
 * of their own, so you import them instead of spelling their names:
 *
 *     const app = Database.make("app", Extensions.uuid, Extensions.regexp, users)
 *     Extensions.uuid.with("/opt/sqlite/ext/uuid")
 *
 * An extension's functions are in a namespace of its name, capitalized:
 * `Extensions.Uuid.uuid()`, `Extensions.Regexp.matches(text, pattern)`,
 * `Extensions.Series.generate(1, 10, 1, "n")`.
 *
 * An extension with tables and columns of its own lives in its own module,
 * as that module's `extension`, with its tables and functions beside it:
 * `Fts5`, `Rtree`, `Geopoly`, `MathFunctions`, `SqliteVec`, `Spellfix1`,
 * `Sqlean`.
 *
 * The built-in ones (compiled into `node:sqlite`, D1 and libSQL) load
 * nothing. The loadable ones are the extensions in SQLite's own source tree
 * (`ext/misc`), which you compile yourself or get from your distribution:
 * each loads the library of its name from the system's library path, or
 * from the path given with `with`.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import { Dialect, Table } from "@thomasfosterau/effect-orm";
import {
  type Aggregate,
  type Expr,
  make,
  type Predicate,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  type OrNullable,
  nullable,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import {
  call,
  list,
  type NullIf,
  type Num,
  type TablesOf,
  type Text,
  type TypeOf,
} from "./internal/fn.ts";

// Built in

/** FTS3 and FTS4 full-text search (`USING fts4(...)`), the predecessors of `Fts5`. */
export const fts4: Extension.Extension<"fts4"> = Extension.make("fts4");
/** The `dbstat` virtual table: disk usage per table and index. */
export const dbstat: Extension.Extension<"dbstat"> = Extension.make("dbstat");

// ext/misc: loadable

/** A source of `generate_series(start, stop, step)` rows, with an integer `value` column. */
export type Series<A extends string> = Table.Table<
  A,
  Table.DerivedColumns<A, { value: number }>,
  never
>;

/**
 * `generate_series(start, stop, step)` as a source named `alias`: the
 * integers from `start` to `stop`.
 *
 *     const n = Extensions.Series.generate(1, 10, 1, "n")
 *     db.select({ n: n.value }).from(n)
 */
const generateSeries = <const A extends string>(
  start: number,
  stop: number,
  step: number,
  alias: A,
): Series<A> =>
  // SAFETY: the series table has the one `value` column declared, under `alias`.
  Table.unsafeMakeDerived(
    alias,
    { value: SqlInt },
    {
      sqlName: "",
      source: raw(
        call("generate_series", [start, stop, step]),
        ` AS ${Dialect.sqlite.quote(alias)}`,
      ),
    },
  ) as never;

/** `series`: the `generate_series` table-valued function (`Series.generate`). Built into the SQLite shell, not the library. */
export const series: Extension.Extension<"series"> = Extension.make("series", { load: "series" });

/** The functions of `series`. */
export const Series = { generate: generateSeries };

/** The functions of `uuid`. */
export const Uuid = {
  /** `uuid()`: a random (version 4) UUID, as text. */
  uuid: (): Expr<string, SqliteOnly> => make(call("uuid", []), Schema.String),
  /** `uuid_str(x)`: a UUID (text or blob) as canonical text; NULL if it isn't one. */
  str: <X extends Text | Expr<OrNullable<Uint8Array>, string>>(
    value: X,
  ): Expr<Option.Option<string>, TablesOf<X> | SqliteOnly> =>
    make(call("uuid_str", [value]), nullable(Schema.String)),
  /** `uuid_blob(x)`: a UUID as its 16 bytes; NULL if it isn't one. */
  blob: <X extends Text | Expr<OrNullable<Uint8Array>, string>>(
    value: X,
  ): Expr<Option.Option<Uint8Array>, TablesOf<X> | SqliteOnly> =>
    // SAFETY: `nullable` takes any codec; the brand of `Uint8Array`'s schema does not matter here.
    make(call("uuid_blob", [value]), nullable(Schema.Uint8Array as never)),
};

/** `uuid`: `uuid()`, `uuid_str` and `uuid_blob`. */
export const uuid: Extension.Extension<"uuid"> = Extension.make("uuid", {
  load: "uuid",
});

/** The functions of `regexp`. */
export const Regexp = {
  /** `text REGEXP pattern`: `text` matches the regular expression. */
  matches: <T extends Text, P extends Text>(
    text: T,
    pattern: P,
  ): Predicate<TablesOf<T> | TablesOf<P> | SqliteOnly> =>
    make(raw(list([text]), " REGEXP ", list([pattern])), nullable(SqlBoolean)),
};

/** `regexp`: the `REGEXP` operator. (`Sqlean.regexp` is a fuller alternative.) */
export const regexp: Extension.Extension<"regexp"> = Extension.make("regexp", {
  load: "regexp",
});

type Agg<X> = Aggregate<Option.Option<number>, TablesOf<X>>;
const agg = (node: ReturnType<typeof call>) =>
  // SAFETY: an aggregate decodes a nullable number, and is never NULL because an argument is.
  ({ ...make(node, nullable(SqlNumber)), propagatesNull: false }) as never;

/** The functions of `percentile`. */
export const Percentile = {
  /** `median(x)`. */
  median: <X extends Num>(value: X): Agg<X> => agg(call("median", [value])),
  /** `percentile(x, p)`, `position` from 0 to 100. */
  percentile: <X extends Num>(value: X, position: number): Agg<X> =>
    agg(call("percentile", [value, position])),
  /** `percentile_cont(x, p)`, `position` from 0 to 1: interpolated. */
  percentileCont: <X extends Num>(value: X, position: number): Agg<X> =>
    agg(call("percentile_cont", [value, position])),
  /** `percentile_disc(x, p)`, `position` from 0 to 1: one of the values. */
  percentileDisc: <X extends Num>(value: X, position: number): Agg<X> =>
    agg(call("percentile_disc", [value, position])),
};

/**
 * `percentile`: the `median`, `percentile`, `percentile_cont` and
 * `percentile_disc` aggregates. SQLite 3.51+ compiled with
 * `SQLITE_ENABLE_PERCENTILE` has them built in: declare
 * `Extension.make("percentile")` (which loads nothing) and use these
 * functions as they are.
 */
export const percentile: Extension.Extension<"percentile"> = Extension.make("percentile", {
  load: "percentile",
});

/** The functions of `decimal`. */
export const Decimal = {
  /** `decimal(x)`: `value` as exact decimal text. */
  decimal: <X extends Text | Num>(
    value: X,
  ): Expr<NullIf<TypeOf<X>, string>, TablesOf<X> | SqliteOnly> =>
    make(call("decimal", [value]), resultOf(Schema.String, value)),
  /** `decimal_add(a, b)`. */
  add: <A extends Text, B extends Text>(
    firstValue: A,
    secondValue: B,
  ): Expr<Option.Option<string>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
    make(call("decimal_add", [firstValue, secondValue]), nullable(Schema.String)),
  /** `decimal_sub(a, b)`. */
  sub: <A extends Text, B extends Text>(
    firstValue: A,
    secondValue: B,
  ): Expr<Option.Option<string>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
    make(call("decimal_sub", [firstValue, secondValue]), nullable(Schema.String)),
  /** `decimal_mul(a, b)`. */
  mul: <A extends Text, B extends Text>(
    firstValue: A,
    secondValue: B,
  ): Expr<Option.Option<string>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
    make(call("decimal_mul", [firstValue, secondValue]), nullable(Schema.String)),
  /** `decimal_cmp(a, b)`: -1, 0 or 1. */
  cmp: <A extends Text, B extends Text>(
    firstValue: A,
    secondValue: B,
  ): Expr<Option.Option<number>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
    make(call("decimal_cmp", [firstValue, secondValue]), nullable(SqlInt)),
  /** `decimal_sum(x)`: an exact sum. */
  sum: <X extends Text>(value: X): Aggregate<Option.Option<string>, TablesOf<X>> =>
    // SAFETY: the aggregate decodes nullable text, and is never NULL because an argument is.
    ({
      ...make(call("decimal_sum", [value]), nullable(Schema.String)),
      propagatesNull: false,
    }) as never,
};

/** `decimal`: exact decimal arithmetic on text. */
export const decimal: Extension.Extension<"decimal"> = Extension.make("decimal", {
  load: "decimal",
});

/** The functions of `sha3`. */
export const Sha3 = {
  /** `sha3(x, bits)`: the SHA-3 hash (224, 256, 384 or 512 bits; 256 by default). */
  hash: <X extends Text | Expr<OrNullable<Uint8Array>, string>>(
    value: X,
    bits: 224 | 256 | 384 | 512 = 256,
  ): Expr<Option.Option<Uint8Array>, TablesOf<X> | SqliteOnly> =>
    // SAFETY: `nullable` takes any codec; the brand of `Uint8Array`'s schema does not matter here.
    make(call("sha3", [value, bits]), nullable(Schema.Uint8Array as never)),
};

/** `sha3` (library `shathree`): the `sha3` function. */
export const sha3: Extension.Extension<"sha3"> = Extension.make("sha3", {
  load: "shathree",
});

/** `csv`: the `csv` virtual table, over a CSV file or text. */
export const csv: Extension.Extension<"csv"> = Extension.make("csv", { load: "csv" });
/** `fileio`: `readfile`, `writefile` and the `fsdir` table. */
export const fileio: Extension.Extension<"fileio"> = Extension.make("fileio", { load: "fileio" });
/** `closure`: the `transitive_closure` virtual table, for trees stored as parent links. */
export const closure: Extension.Extension<"closure"> = Extension.make("closure", {
  load: "closure",
});
/** `zipfile`: read and write ZIP archives as tables. */
export const zipfile: Extension.Extension<"zipfile"> = Extension.make("zipfile", {
  load: "zipfile",
});
