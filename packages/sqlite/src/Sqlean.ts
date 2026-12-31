/**
 * sqlean (github.com/nalgeon/sqlean): the "standard library" of loadable
 * SQLite extensions, typed. Each module is an extension of its own, loaded
 * from the library of its name (`regexp`, `uuid`...), and `Sqlean.extension`
 * is the bundle (the `sqlean` library), which provides every module:
 *
 *     const app = Database.make("app", Sqlean.extension, users)
 *     // Sqlite.layer({ filename, extensions: [app] }) loads it.
 *
 *     db.select({ id: users.id, slug: Sqlean.Text.lower(users.name) })
 *       .from(users)
 *       .where(Sqlean.Regexp.like(users.email, "@example\\.(com|org)$"))
 *
 *     Sqlean.extension.with("/opt/sqlean/sqlean")   // the library elsewhere
 *     Database.make("app", Sqlean.uuid, users)      // one module: Sqlean.uuid.with(path)
 *
 * Each module is an extension value (`Sqlean.regexp`) and a namespace of
 * its functions (`Sqlean.Regexp.like`). Most functions return NULL for a
 * NULL or invalid argument, so their results are nullable. Written against
 * sqlean 0.29.
 */
import * as Option from "effect/Option";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import { Dialect, type Requirement, Table } from "@thomasfosterau/effect-orm";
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
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import { type Blob, call, type Num, type TablesOf, type Text as TextArg } from "./internal/fn.ts";

// SAFETY: `nullable` takes any codec; the brand of `Uint8Array`'s schema does not matter here.
const Bytes = nullable(Schema.Uint8Array as never);
const Str = nullable(Schema.String);
const Int = nullable(SqlInt);
const Real = nullable(SqlNumber);
const Bool = nullable(SqlBoolean);

type Data = TextArg | Blob;
type Fn1<R> = <X extends Data | Num>(x: X) => Expr<Option.Option<R>, TablesOf<X> | SqliteOnly>;
type Fn2<R> = <X extends Data | Num, Y extends Data | Num>(
  x: X,
  y: Y,
) => Expr<Option.Option<R>, TablesOf<X> | TablesOf<Y> | SqliteOnly>;

const fn1 =
  <R>(name: string, codec: Schema.Top): Fn1<R> =>
  (value) =>
    // SAFETY: the codec decodes `R`, as each call site names it.
    make(call(name, [value]), codec as never);
const fn2 =
  <R>(name: string, codec: Schema.Top): Fn2<R> =>
  (firstValue, secondValue) =>
    // SAFETY: the codec decodes `R`, as each call site names it.
    make(call(name, [firstValue, secondValue]), codec as never);
const aggregate = <X>(
  name: string,
  args: ReadonlyArray<any>,
): Aggregate<Option.Option<number>, TablesOf<X>> =>
  // SAFETY: an aggregate over real values is a nullable real, and never NULL because an argument
  // is.
  ({ ...make(call(name, args), Real), propagatesNull: false }) as never;

const defineModule = <const Name extends string>(name: Name, library: string) =>
  Extension.make(name, { load: library });

// ---------------------------------------------------------------------------
// crypto
// ---------------------------------------------------------------------------

export type HashAlgorithm =
  | "blake3"
  | "md5"
  | "sha1"
  | "sha256"
  | "sha384"
  | "sha512"
  | "xxh32"
  | "xxh64"
  | "xxh3_64"
  | "xxh3_128";
export type Encoding = "base32" | "base64" | "base85" | "hex" | "url";

const cryptoMembers = {
  /** `crypto_<algorithm>(data)`: the hash's bytes. */
  hash: <X extends Data>(
    algorithm: HashAlgorithm,
    data: X,
  ): Expr<Option.Option<Uint8Array>, TablesOf<X> | SqliteOnly> =>
    make(call(`crypto_${algorithm}`, [data]), Bytes),
  /** `crypto_<algorithm>_agg(data)`: the hash of the group's values, concatenated. */
  hashAgg: <X extends Data>(
    algorithm: HashAlgorithm,
    data: X,
  ): Aggregate<Option.Option<Uint8Array>, TablesOf<X>> =>
    // SAFETY: an aggregate over bytes is nullable bytes, and never NULL because an argument is.
    ({ ...make(call(`crypto_${algorithm}_agg`, [data]), Bytes), propagatesNull: false }) as never,
  /** `crypto_encode(data, encoding)`: bytes as text. */
  encode: <X extends Data>(
    data: X,
    encoding: Encoding,
  ): Expr<Option.Option<string>, TablesOf<X> | SqliteOnly> =>
    make(call("crypto_encode", [data, encoding]), Str),
  /** `crypto_decode(text, encoding)`: text back to bytes; NULL if it doesn't decode. */
  decode: <X extends TextArg>(
    text: X,
    encoding: Encoding,
  ): Expr<Option.Option<Uint8Array>, TablesOf<X> | SqliteOnly> =>
    make(call("crypto_decode", [text, encoding]), Bytes),
};

/** Hashes (MD5, SHA-1/2, BLAKE3, xxHash) and encodings (base32/64/85, hex, url). */
export const crypto = defineModule("sqlean_crypto", "crypto");
/** The functions of `crypto`. */
export const Crypto = cryptoMembers;

// ---------------------------------------------------------------------------
// fuzzy
// ---------------------------------------------------------------------------

const fuzzyMembers = {
  /** `fuzzy_damlev(a, b)`: Damerau-Levenshtein distance. */
  damlev: fn2<number>("fuzzy_damlev", Int),
  /** `fuzzy_editdist(a, b)`: spellfix1's edit distance (ASCII). */
  editdist: fn2<number>("fuzzy_editdist", Int),
  /** `fuzzy_hamming(a, b)`: Hamming distance; NULL for strings of different lengths. */
  hamming: fn2<number>("fuzzy_hamming", Int),
  /** `fuzzy_jarowin(a, b)`: Jaro-Winkler similarity, 0 to 1. */
  jarowin: fn2<number>("fuzzy_jarowin", Real),
  /** `fuzzy_leven(a, b)`: Levenshtein distance. */
  leven: fn2<number>("fuzzy_leven", Int),
  /** `fuzzy_osadist(a, b)`: optimal string alignment distance. */
  osadist: fn2<number>("fuzzy_osadist", Int),
  /** `fuzzy_caver(x)`: Caverphone code (ASCII). */
  caver: fn1<string>("fuzzy_caver", Str),
  /** `fuzzy_phonetic(x)`: spellfix1's phonetic hash (ASCII). */
  phonetic: fn1<string>("fuzzy_phonetic", Str),
  /** `fuzzy_soundex(x)`: Soundex code (ASCII). */
  soundex: fn1<string>("fuzzy_soundex", Str),
  /** `fuzzy_rsoundex(x)`: Refined Soundex code (ASCII). */
  rsoundex: fn1<string>("fuzzy_rsoundex", Str),
  /** `fuzzy_translit(x)`: `x` transliterated to ASCII. */
  translit: fn1<string>("fuzzy_translit", Str),
  /** `fuzzy_script(x)`: the ISO 15924 code of `x`'s script. */
  script: fn1<number>("fuzzy_script", Int),
};

/** Fuzzy matching: edit distances and phonetic codes. */
export const fuzzy = defineModule("sqlean_fuzzy", "fuzzy");
/** The functions of `fuzzy`. */
export const Fuzzy = fuzzyMembers;

// ---------------------------------------------------------------------------
// ipaddr
// ---------------------------------------------------------------------------

const ipaddrMembers = {
  /** `ip_family(ip)`: 4 or 6. */
  family: fn1<number>("ip_family", Int),
  /** `ip_host(ip)`: the address without its prefix length. */
  host: fn1<string>("ip_host", Str),
  /** `ip_masklen(ip)`: the prefix length. */
  masklen: fn1<number>("ip_masklen", Int),
  /** `ip_network(ip)`: the network address, with its prefix length. */
  network: fn1<string>("ip_network", Str),
  /** `ip_contains(subnet, ip)`: the subnet contains the address. */
  contains: <S extends TextArg, I extends TextArg>(
    subnet: S,
    ip: I,
  ): Predicate<TablesOf<S> | TablesOf<I> | SqliteOnly> =>
    make(call("ip_contains", [subnet, ip]), Bool),
};

/** IP addresses and subnets (IPv4 and IPv6), as text. */
export const ipaddr = defineModule("sqlean_ipaddr", "ipaddr");
/** The functions of `ipaddr`. */
export const Ipaddr = ipaddrMembers;

// ---------------------------------------------------------------------------
// math
// ---------------------------------------------------------------------------

const mathMembers = {
  /** `math_round(x, digits)`: `value` rounded half away from zero. */
  round: <X extends Num>(
    value: X,
    digits = 0,
  ): Expr<Option.Option<number>, TablesOf<X> | SqliteOnly> =>
    make(call("math_round", [value, digits]), Real),
};

/**
 * Math functions under their standard names (`sqrt`, `pow`... use
 * `MathFunctions` to call them) and with a `math_` prefix, plus
 * `math_round`. Loading it replaces SQLite's built-in math functions on
 * the connection.
 */
export const math = defineModule("sqlean_math", "math");
/** The functions of `math`. */
export const Math = mathMembers;

// ---------------------------------------------------------------------------
// regexp
// ---------------------------------------------------------------------------

const regexpMembers = {
  /** `regexp_like(text, pattern)`: `text` matches the PCRE2 pattern (also `text REGEXP pattern`). */
  like: <T extends TextArg, P extends TextArg>(
    text: T,
    pattern: P,
  ): Predicate<TablesOf<T> | TablesOf<P> | SqliteOnly> =>
    make(call("regexp_like", [text, pattern]), Bool),
  /** `regexp_substr(text, pattern)`: the first match. */
  substr: <T extends TextArg, P extends TextArg>(
    text: T,
    pattern: P,
  ): Expr<Option.Option<string>, TablesOf<T> | TablesOf<P> | SqliteOnly> =>
    make(call("regexp_substr", [text, pattern]), Str),
  /** `regexp_capture(text, pattern, group)`: a group of the first match (0, the default, is the whole match). */
  capture: <T extends TextArg, P extends TextArg>(
    text: T,
    pattern: P,
    group = 0,
  ): Expr<Option.Option<string>, TablesOf<T> | TablesOf<P> | SqliteOnly> =>
    make(call("regexp_capture", [text, pattern, group]), Str),
  /** `regexp_replace(text, pattern, replacement)`: every match replaced (`$1` refers to a group). */
  replace: <T extends TextArg, P extends TextArg, R extends TextArg>(
    text: T,
    pattern: P,
    replacement: R,
  ): Expr<Option.Option<string>, TablesOf<T> | TablesOf<P> | TablesOf<R> | SqliteOnly> =>
    make(call("regexp_replace", [text, pattern, replacement]), Str),
};

/** PCRE2 regular expressions, and the `REGEXP` operator. */
export const regexp = defineModule("sqlean_regexp", "regexp");
/** The functions of `regexp`. */
export const Regexp = regexpMembers;

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

/** `stats_seq(start, stop, step)` rows, as a source named `alias`, with an integer `value`. */
export const seq = <const A extends string>(
  start: number,
  stop: number,
  step: number,
  alias: A,
): Table.Table<A, Table.DerivedColumns<A, { value: number }>, never> =>
  // SAFETY: the derived table has the one `value` column declared, under `alias`.
  Table.unsafeMakeDerived(
    alias,
    { value: SqlInt },
    {
      sqlName: "",
      source: raw(call("stats_seq", [start, stop, step]), ` AS ${Dialect.sqlite.quote(alias)}`),
    },
  ) as never;

const statsMembers = {
  /** `stats_median(x)`. */
  median: <X extends Num>(value: X) => aggregate<X>("stats_median", [value]),
  /** `stats_p25(x)`. */
  p25: <X extends Num>(value: X) => aggregate<X>("stats_p25", [value]),
  /** `stats_p75(x)`. */
  p75: <X extends Num>(value: X) => aggregate<X>("stats_p75", [value]),
  /** `stats_p90(x)`. */
  p90: <X extends Num>(value: X) => aggregate<X>("stats_p90", [value]),
  /** `stats_p95(x)`. */
  p95: <X extends Num>(value: X) => aggregate<X>("stats_p95", [value]),
  /** `stats_p99(x)`. */
  p99: <X extends Num>(value: X) => aggregate<X>("stats_p99", [value]),
  /** `stats_perc(x, p)`: the `p`th percentile, `position` from 0 to 100. */
  perc: <X extends Num>(value: X, position: number) =>
    aggregate<X>("stats_perc", [value, position]),
  /** `stats_var(x)`: sample variance. */
  variance: <X extends Num>(value: X) => aggregate<X>("stats_var", [value]),
  /** `stats_var_pop(x)`: population variance. */
  variancePop: <X extends Num>(value: X) => aggregate<X>("stats_var_pop", [value]),
  /** `stats_stddev(x)`: sample standard deviation. */
  stddev: <X extends Num>(value: X) => aggregate<X>("stats_stddev", [value]),
  /** `stats_stddev_pop(x)`: population standard deviation. */
  stddevPop: <X extends Num>(value: X) => aggregate<X>("stats_stddev_pop", [value]),
  seq,
};

/** Statistics aggregates (median, percentiles, variance) and `stats_seq`. */
export const stats = defineModule("sqlean_stats", "stats");
/** The functions of `stats`. */
export const Stats = statsMembers;

// ---------------------------------------------------------------------------
// text
// ---------------------------------------------------------------------------

type T1<A> = Expr<Option.Option<string>, TablesOf<A>>;
type Tn<A extends ReadonlyArray<unknown>> = Expr<Option.Option<string>, TablesOf<A[number]>>;

const textMembers = {
  /** `text_substring(s, start, length)`: characters from `start` (from 1). */
  substring: <S extends TextArg>(value: S, start: number, length?: number): T1<S> =>
    make(
      call("text_substring", length === undefined ? [value, start] : [value, start, length]),
      Str,
    ),
  /** `text_slice(s, start, end)`: characters `start` to `end` (exclusive; negative counts from the end). */
  slice: <S extends TextArg>(value: S, start: number, end?: number): T1<S> =>
    make(call("text_slice", end === undefined ? [value, start] : [value, start, end]), Str),
  /** `text_left(s, n)`: the first `count` characters. */
  left: <S extends TextArg>(value: S, count: number): T1<S> =>
    make(call("text_left", [value, count]), Str),
  /** `text_right(s, n)`: the last `count` characters. */
  right: <S extends TextArg>(value: S, count: number): T1<S> =>
    make(call("text_right", [value, count]), Str),
  /** `text_index(s, other)`: where `other` first occurs (from 1), 0 if not at all. */
  index: fn2<number>("text_index", Int),
  /** `text_last_index(s, other)`: where `other` last occurs, 0 if not at all. */
  lastIndex: fn2<number>("text_last_index", Int),
  /** `text_contains(s, other)`. */
  contains: <S extends TextArg, O extends TextArg>(
    value: S,
    other: O,
  ): Predicate<TablesOf<S> | TablesOf<O> | SqliteOnly> =>
    make(call("text_contains", [value, other]), Bool),
  /** `text_has_prefix(s, prefix)`. */
  hasPrefix: <S extends TextArg, O extends TextArg>(
    value: S,
    prefix: O,
  ): Predicate<TablesOf<S> | TablesOf<O> | SqliteOnly> =>
    make(call("text_has_prefix", [value, prefix]), Bool),
  /** `text_has_suffix(s, suffix)`. */
  hasSuffix: <S extends TextArg, O extends TextArg>(
    value: S,
    suffix: O,
  ): Predicate<TablesOf<S> | TablesOf<O> | SqliteOnly> =>
    make(call("text_has_suffix", [value, suffix]), Bool),
  /** `text_count(s, other)`: how many times `other` occurs. */
  count: fn2<number>("text_count", Int),
  /** `text_like(pattern, s)`: a case-insensitive (Unicode) LIKE. */
  like: <P extends TextArg, S extends TextArg>(
    pattern: P,
    value: S,
  ): Predicate<TablesOf<P> | TablesOf<S> | SqliteOnly> =>
    make(call("text_like", [pattern, value]), Bool),
  /** `text_split(s, separator, n)`: the `n`th part (from 1; negative counts from the end). */
  split: <S extends TextArg>(value: S, separator: string, count: number): T1<S> =>
    make(call("text_split", [value, separator, count]), Str),
  /** `text_concat(...)`: the strings joined, NULLs skipped. */
  concat: <const A extends ReadonlyArray<TextArg>>(...strings: A): Tn<A> =>
    make(call("text_concat", strings), Str),
  /** `text_join(separator, ...)`: the strings joined with `separator`, NULLs skipped. */
  join: <const A extends ReadonlyArray<TextArg>>(separator: string, ...strings: A): Tn<A> =>
    make(call("text_join", [separator, ...strings]), Str),
  /** `text_repeat(s, n)`. */
  repeat: <S extends TextArg>(value: S, count: number): T1<S> =>
    make(call("text_repeat", [value, count]), Str),
  /** `text_ltrim(s, chars)`: without leading `chars` (spaces by default). */
  ltrim: <S extends TextArg>(value: S, chars?: string): T1<S> =>
    make(call("text_ltrim", chars === undefined ? [value] : [value, chars]), Str),
  /** `text_rtrim(s, chars)`: without trailing `chars`. */
  rtrim: <S extends TextArg>(value: S, chars?: string): T1<S> =>
    make(call("text_rtrim", chars === undefined ? [value] : [value, chars]), Str),
  /** `text_trim(s, chars)`: without leading and trailing `chars`. */
  trim: <S extends TextArg>(value: S, chars?: string): T1<S> =>
    make(call("text_trim", chars === undefined ? [value] : [value, chars]), Str),
  /** `text_lpad(s, length, fill)`: padded on the left to `length` characters. */
  lpad: <S extends TextArg>(value: S, length: number, fill?: string): T1<S> =>
    make(call("text_lpad", fill === undefined ? [value, length] : [value, length, fill]), Str),
  /** `text_rpad(s, length, fill)`: padded on the right to `length` characters. */
  rpad: <S extends TextArg>(value: S, length: number, fill?: string): T1<S> =>
    make(call("text_rpad", fill === undefined ? [value, length] : [value, length, fill]), Str),
  /** `text_upper(s)`: upper case (Unicode). */
  upper: fn1<string>("text_upper", Str),
  /** `text_lower(s)`: lower case (Unicode). */
  lower: fn1<string>("text_lower", Str),
  /** `text_title(s)`: title case. */
  title: fn1<string>("text_title", Str),
  /** `text_casefold(s)`: case-folded, for case-insensitive comparison. */
  casefold: fn1<string>("text_casefold", Str),
  /** `text_replace(s, old, new, count)`: occurrences of `old` replaced (all, or the first `count`). */
  replace: <S extends TextArg>(value: S, old: string, replacement: string, count?: number): T1<S> =>
    make(
      call(
        "text_replace",
        count === undefined ? [value, old, replacement] : [value, old, replacement, count],
      ),
      Str,
    ),
  /** `text_translate(s, from, to)`: each character of `from` replaced by the one at its position in `to`. */
  translate: <S extends TextArg>(value: S, from: string, to: string): T1<S> =>
    make(call("text_translate", [value, from, to]), Str),
  /** `text_reverse(s)`. */
  reverse: fn1<string>("text_reverse", Str),
  /** `text_length(s)`: the length in characters. */
  length: fn1<number>("text_length", Int),
  /** `text_size(s)`: the length in bytes. */
  size: fn1<number>("text_size", Int),
  /** The `text_nocase` collation: Unicode case-insensitive comparison. */
  nocase: "text_nocase" as const,
};

/** Unicode-aware string functions, and the `text_nocase` collation. */
export const text = defineModule("sqlean_text", "text");
/** The functions of `text`. */
export const Text = textMembers;

// ---------------------------------------------------------------------------
// time
// ---------------------------------------------------------------------------

/** A sqlean time value: a 13-byte BLOB. Format it with `fmtIso` to read it. */
export type Time = Uint8Array & { readonly SqleanTime: unique symbol };
/** A duration in nanoseconds. */
export type Duration = number;

type TimeArg = Expr<OrNullable<Time>, string> | Time;
type TimeResult<A> = Expr<Option.Option<Time>, TablesOf<A>>;
// SAFETY: sqlean's time values are blobs, which `Bytes` decodes.
const asTime = (node: ReturnType<typeof call>) => make(node, Bytes) as never;

export type TimeField =
  | "millennium"
  | "century"
  | "decade"
  | "year"
  | "quarter"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second"
  | "millisecond"
  | "microsecond"
  | "nanosecond"
  | "isoyear"
  | "isoweek"
  | "isodow"
  | "yearday"
  | "weekday"
  | "epoch";

const timeMembers = {
  /** `time_now()`. */
  // SAFETY: sqlean's time values are blobs, which `Uint8Array`'s schema decodes.
  now: (): Expr<Time, SqliteOnly> => make(call("time_now", []), Schema.Uint8Array as never),
  /** `time_date(year, month, day, hour, minute, second, nsec, offsetSec)`. */
  date: (
    year: Num,
    month: Num,
    day: Num,
    ...rest: [hour?: Num, minute?: Num, second?: Num, nsec?: Num, offsetSec?: Num]
  ): Expr<Option.Option<Time>, string> =>
    // SAFETY: `call` takes the arguments as they are; the optional ones are left out.
    asTime(call("time_date", [year, month, day, ...rest] as never)),
  /** `time_get(t, field)`: one field of the time. */
  get: <T extends TimeArg>(
    value: T,
    field: TimeField,
  ): Expr<Option.Option<number>, TablesOf<T> | SqliteOnly> =>
    make(call("time_get", [value, field]), Real),
  /** `time_unix(seconds)`: a time from a Unix timestamp. */
  unix: <S extends Num>(seconds: S): TimeResult<S> => asTime(call("time_unix", [seconds])),
  /** `time_milli(ms)`: a time from Unix milliseconds. */
  milli: <S extends Num>(ms: S): TimeResult<S> => asTime(call("time_milli", [ms])),
  /** `time_to_unix(t)`: Unix seconds. */
  toUnix: <T extends TimeArg>(value: T): Expr<Option.Option<number>, TablesOf<T> | SqliteOnly> =>
    make(call("time_to_unix", [value]), Int),
  /** `time_to_milli(t)`: Unix milliseconds. */
  toMilli: <T extends TimeArg>(value: T): Expr<Option.Option<number>, TablesOf<T> | SqliteOnly> =>
    make(call("time_to_milli", [value]), Int),
  /** `time_compare(t, u)`: -1, 0 or 1. */
  compare: <T extends TimeArg, U extends TimeArg>(
    firstValue: T,
    secondValue: U,
  ): Expr<Option.Option<number>, TablesOf<T> | TablesOf<U> | SqliteOnly> =>
    make(call("time_compare", [firstValue, secondValue]), Int),
  /** `time_add(t, duration)`: `duration` nanoseconds later. */
  add: <T extends TimeArg, D extends Num>(value: T, duration: D): TimeResult<T | D> =>
    asTime(call("time_add", [value, duration])),
  /** `time_add_date(t, years, months, days)`. */
  addDate: <T extends TimeArg>(
    value: T,
    years: Num,
    months: Num = 0,
    days: Num = 0,
  ): TimeResult<T> => asTime(call("time_add_date", [value, years, months, days])),
  /** `time_sub(t, u)`: the duration from `secondValue` to `firstValue`, in nanoseconds. */
  sub: <T extends TimeArg, U extends TimeArg>(
    firstValue: T,
    secondValue: U,
  ): Expr<Option.Option<Duration>, TablesOf<T> | TablesOf<U> | SqliteOnly> =>
    make(call("time_sub", [firstValue, secondValue]), Int),
  /** `time_trunc(t, field)`: truncated to the field (`"day"`, `"hour"`...). */
  trunc: <T extends TimeArg>(value: T, field: TimeField): TimeResult<T> =>
    asTime(call("time_trunc", [value, field])),
  /** `time_fmt_iso(t, offsetSec)`: ISO 8601 text. */
  fmtIso: <T extends TimeArg>(
    value: T,
    offsetSec?: number,
  ): Expr<Option.Option<string>, TablesOf<T> | SqliteOnly> =>
    make(call("time_fmt_iso", offsetSec === undefined ? [value] : [value, offsetSec]), Str),
  /** `time_parse(s)`: a time from ISO 8601 text. */
  parse: <S extends TextArg>(value: S): TimeResult<S> => asTime(call("time_parse", [value])),
};

/** High-precision dates and times (as 13-byte values) and durations (in nanoseconds). */
export const time = defineModule("sqlean_time", "time");
/** The functions of `time`. */
export const Time = timeMembers;

// ---------------------------------------------------------------------------
// uuid
// ---------------------------------------------------------------------------

const uuidMembers = {
  /** `uuid4()`: a random UUID, as text. */
  uuid4: (): Expr<string, SqliteOnly> => make(call("uuid4", []), Schema.String),
  /** `uuid7()`: a time-ordered UUID, as text. */
  uuid7: (): Expr<string, SqliteOnly> => make(call("uuid7", []), Schema.String),
  /** `uuid7_timestamp_ms(uuid)`: the Unix milliseconds of a version 7 UUID. */
  uuid7TimestampMs: fn1<number>("uuid7_timestamp_ms", Int),
  /** `uuid_str(uuid)`: a UUID (text or blob) as canonical text. */
  str: fn1<string>("uuid_str", Str),
  /** `uuid_blob(uuid)`: a UUID as its 16 bytes. */
  blob: fn1<Uint8Array>("uuid_blob", Bytes),
};

/** UUIDs: version 4 and 7, as text or bytes. */
export const uuid = defineModule("sqlean_uuid", "uuid");
/** The functions of `uuid`. */
export const Uuid = uuidMembers;

// ---------------------------------------------------------------------------
// The rest, and the bundle
// ---------------------------------------------------------------------------

/** `define(name, body)` user-defined functions, `eval(sql)` and `define` table-valued functions. */
export const define = defineModule("sqlean_define", "define");
/** File I/O: `fileio_read`, `fileio_write`, `fileio_ls`... */
export const fileio = defineModule("sqlean_fileio", "fileio");
/** The `vsv` virtual table, over CSV and other separated-values files. */
export const vsv = defineModule("sqlean_vsv", "vsv");

type ModuleName =
  | "sqlean_crypto"
  | "sqlean_define"
  | "sqlean_fileio"
  | "sqlean_fuzzy"
  | "sqlean_ipaddr"
  | "sqlean_math"
  | "sqlean_regexp"
  | "sqlean_stats"
  | "sqlean_text"
  | "sqlean_time"
  | "sqlean_uuid"
  | "sqlean_vsv";

/**
 * The bundle: every sqlean module, in the `sqlean` library. It provides
 * each module, so `Table.requires(users, Sqlean.regexp)` is satisfied by
 * declaring the bundle.
 */
export const extension: Extension.Extension<"sqlean"> & Requirement.Provides<ModuleName> =
  // SAFETY: the sqlean extension provides the modules `ModuleName` names.
  Extension.make("sqlean", { load: "sqlean" }) as never;
