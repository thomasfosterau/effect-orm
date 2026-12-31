/**
 * pg_roaringbitmap: compressed bitmaps of 32-bit integers, for fast set
 * operations (audiences, tags, permissions, funnels) and their counts.
 *
 *     const segments = Table.make("segments", {
 *       id: Column.integer().autoIncrement(),
 *       members: Roaringbitmap.roaringbitmap(),
 *     })
 *     const app = Database.make("app", Roaringbitmap.extension, segments)
 *
 *     yield* db.insert(segments).values({ members: [1, 2, 3] })
 *     db.select({ n: Roaringbitmap.cardinality(segments.members) })
 *       .from(segments)
 *       .where(Roaringbitmap.contains(segments.members, userId))
 *     db.select({ everyone: Roaringbitmap.orAgg(segments.members) }).from(segments)
 *
 * Bitmaps decode as arrays of integers in the bitmap's order (unsigned:
 * negative numbers sort after positive ones), whichever output format the
 * server is set to (`roaringbitmap.output_format`).
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Dialect, Requirement } from "@thomasfosterau/effect-orm";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import {
  type Aggregate,
  type Expr,
  type AnyCodec,
  isExpr,
  make,
  type Node,
  param,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  type OrNullable,
  type NullableIf,
  nullable,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import * as Predicate from "effect/Predicate";

/** The `roaringbitmap` extension. */
export const extension: Extension.Extension<"roaringbitmap"> = Extension.make("roaringbitmap");

// ---------------------------------------------------------------------------
// Codec
// ---------------------------------------------------------------------------

const SERIAL_COOKIE_NO_RUN = 12346;
const SERIAL_COOKIE = 12347;

/** Decode Roaring's portable serialization (what `bytea` output holds). */
export const deserialize = (bytes: Uint8Array): Option.Option<globalThis.Array<number>> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 4) return bytes.byteLength === 0 ? Option.some([]) : Option.none();
  let pos = 0;
  const u16 = () => {
    const uint16 = view.getUint16(pos, true);
    pos += 2;
    return uint16;
  };
  const u32 = () => {
    const uint32 = view.getUint32(pos, true);
    pos += 4;
    return uint32;
  };
  const cookie = u32();
  let size: number;
  let runs: Option.Option<Uint8Array> = Option.none();
  if ((cookie & 0xffff) === SERIAL_COOKIE) {
    size = (cookie >>> 16) + 1;
    const ceiling = Math.ceil(size / 8);
    runs = Option.some(bytes.subarray(pos, pos + ceiling));
    pos += ceiling;
  } else if (cookie === SERIAL_COOKIE_NO_RUN) {
    size = u32();
  } else return Option.none();
  const keys: globalThis.Array<number> = [];
  const cards: globalThis.Array<number> = [];
  for (let index = 0; index < size; index++) {
    keys.push(u16());
    cards.push(u16() + 1);
  }
  if (Option.isNone(runs) || size >= 4) pos += 4 * size; // offsets
  const out: globalThis.Array<number> = [];
  const push = (key: number, low: number) => out.push(((key << 16) | low) >> 0);
  for (let index = 0; index < size; index++) {
    const key = Array.getUnsafe(keys, index);
    const isRun = Option.isSome(runs) && (((runs.value[index >> 3] ?? 0) >> (index & 7)) & 1) === 1;
    if (isRun) {
      const total = u16();
      for (let row = 0; row < total; row++) {
        const start = u16();
        const length = u16();
        for (let value = start; value <= start + length; value++) push(key, value);
      }
    } else if (Array.getUnsafe(cards, index) <= 4096) {
      for (let innerIndex = 0; innerIndex < Array.getUnsafe(cards, index); innerIndex++)
        push(key, u16());
    } else {
      for (let weight = 0; weight < 1024; weight++) {
        const word = view.getBigUint64(pos, true);
        pos += 8;
        if (word === 0n) continue;
        for (let bound = 0; bound < 64; bound++)
          if ((word >> BigInt(bound)) & 1n) push(key, weight * 64 + bound);
      }
    }
  }
  return Option.some(out);
};

const fromHex = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
};

const parse = (text: string): Option.Option<globalThis.Array<number>> => {
  const trimText = text.trim();
  if (trimText.startsWith("\\x")) {
    const hex = trimText.slice(2);
    return /^[0-9a-fA-F]*$/.test(hex) && hex.length % 2 === 0
      ? deserialize(fromHex(hex))
      : Option.none();
  }
  if (trimText.startsWith("{") && trimText.endsWith("}")) {
    const inner = trimText.slice(1, -1).trim();
    if (inner === "") return Option.some([]);
    const values = inner.split(",").map((part) => Number(part.trim()));
    return values.every(Number.isInteger) ? Option.some(values) : Option.none();
  }
  return Option.none();
};

/** A bitmap as its text: `{1,2,3}`, or the hex `bytea` form the server prints by default. */
export const codec: Schema.Codec<ReadonlyArray<number>, string> = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Int),
    SchemaTransformation.transformEffect<ReadonlyArray<number>, string>({
      decode: (text) =>
        Effect.mapError(
          Effect.fromOption(parse(text)),
          () => new SchemaIssue.InvalidValue({ message: "Expected a roaringbitmap" }, text),
        ),
      // 32-bit unsigned values are written as the int4 that has their bits.
      encode: (values) => Effect.succeed(`{${values.map((value) => value >> 0).join(",")}}`),
    }),
  ),
);
/** The type `codec` decodes to. */
export type codec = typeof codec.Type;

/** A `roaringbitmap` column, decoded as an array of integers. */
export const roaringbitmap = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof codec, "roaringbitmap">, "postgres">
> => extension.type("roaringbitmap", codec, { readAs: "text" });

// ---------------------------------------------------------------------------
// Functions and operators
// ---------------------------------------------------------------------------

type Bitmap = ReadonlyArray<number>;
type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
type NullIf<Inputs, T> = NullableIf<Inputs, T>;

/** A bitmap argument: an expression, or integers bound as a `roaringbitmap`. */
export type BitmapArg<L extends string> = Expr<OrNullable<Bitmap>, L> | Bitmap;
/** An integer argument: an expression, or a number. */
export type IntArg<L extends string> = Expr<OrNullable<number>, L> | number;

const bitmapNode = (bitmapArg: BitmapArg<string>): Node =>
  isExpr(bitmapArg) ? bitmapArg.node : raw(param(bitmapArg, codec), "::roaringbitmap");

const intNode = (intArg: IntArg<string>): Node =>
  isExpr(intArg) ? intArg.node : raw(param(intArg, Schema.Int), "::integer");

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args.forEach((arg, index) => parts.push(...(index ? [", ", arg] : [arg])));
  return raw(...parts, ")");
};

/** A bitmap-valued expression, selected as text for the codec. */
const bitmap = <T, L extends string>(
  node: Node,
  schema: AnyCodec,
  propagatesNull = true,
): Expr<T, L> => ({
  ...make<T, L>(node, schema, propagatesNull),
  selectNode: raw("CAST(", node, " AS text)"),
});

type SetOp = <A extends BitmapArg<string>, B extends BitmapArg<string>>(
  a: A,
  b: B,
) => Expr<NullIf<TypeOf<A> | TypeOf<B>, Bitmap>, TablesOf<A> | TablesOf<B> | PostgresOnly>;

const setOp =
  (op: string): SetOp =>
  (firstValue, secondValue) =>
    bitmap(
      raw("(", bitmapNode(firstValue), ` ${op} `, bitmapNode(secondValue), ")"),
      resultOf(codec, firstValue, secondValue),
    );

/** `a | b`: the union. */
export const or: SetOp = setOp("|");
/** `a & b`: the intersection. */
export const and: SetOp = setOp("&");
/** `a # b`: the symmetric difference. */
export const xor: SetOp = setOp("#");
/** `a - b`: the members of `a` not in `b`. */
export const andNot: SetOp = setOp("-");

/** `rb_build(array)`: a bitmap of an integer array expression or of numbers. */
export const build = <
  A extends Expr<OrNullable<ReadonlyArray<number>>, string> | ReadonlyArray<number>,
>(
  values: A,
): Expr<NullIf<TypeOf<A>, Bitmap>, TablesOf<A> | PostgresOnly> =>
  bitmap(
    isExpr(values) ? call("rb_build", [values.node]) : bitmapNode(values),
    resultOf(codec, values),
  );

/** `b | n`: the bitmap with `secondValue` added. */
export const add = <B extends BitmapArg<string>, N extends IntArg<string>>(
  firstValue: B,
  secondValue: N,
): Expr<NullIf<TypeOf<B> | TypeOf<N>, Bitmap>, TablesOf<B> | TablesOf<N> | PostgresOnly> =>
  bitmap(
    raw("(", bitmapNode(firstValue), " | ", intNode(secondValue), ")"),
    resultOf(codec, firstValue, secondValue),
  );

/** `b - n`: the bitmap without `secondValue`. */
export const remove = <B extends BitmapArg<string>, N extends IntArg<string>>(
  firstValue: B,
  secondValue: N,
): Expr<NullIf<TypeOf<B> | TypeOf<N>, Bitmap>, TablesOf<B> | TablesOf<N> | PostgresOnly> =>
  bitmap(
    raw("(", bitmapNode(firstValue), " - ", intNode(secondValue), ")"),
    resultOf(codec, firstValue, secondValue),
  );

type Test<X> = <B extends BitmapArg<string>, O extends X>(
  b: B,
  other: O,
) => Expr<NullIf<TypeOf<B> | TypeOf<O>, boolean>, TablesOf<B> | TablesOf<O> | PostgresOnly>;

const otherNode = (options: IntArg<string> | BitmapArg<string>): Node =>
  // SAFETY: what is left of the union after numbers: an array is a bitmap's members, anything else
  // an expression.
  Predicate.isNumber(options)
    ? intNode(options)
    : globalThis.Array.isArray(options)
      ? bitmapNode(options as Bitmap)
      : (options as Expr<unknown, string>).node;

/** `b @> x`: whether `value` holds the integer `x`, or every member of the bitmap `x`. */
export const contains: Test<IntArg<string> | BitmapArg<string>> = (value, other) =>
  make(
    raw("(", bitmapNode(value), " @> ", otherNode(other), ")"),
    resultOf(SqlBoolean, value, other),
  );

/** `b <@ x`: whether every member of `value` is in the bitmap `x`. */
export const containedBy: Test<BitmapArg<string>> = (value, other) =>
  make(
    raw("(", bitmapNode(value), " <@ ", bitmapNode(other), ")"),
    resultOf(SqlBoolean, value, other),
  );

/** `a && b`: whether the bitmaps share a member. */
export const intersects: Test<BitmapArg<string>> = (value, other) =>
  make(
    raw("(", bitmapNode(value), " && ", bitmapNode(other), ")"),
    resultOf(SqlBoolean, value, other),
  );

type Unary<T> = <B extends BitmapArg<string>>(
  b: B,
) => Expr<NullIf<TypeOf<B>, T>, TablesOf<B> | PostgresOnly>;

const count =
  (name: string): Unary<number> =>
  (value) =>
    make(call(name, [bitmapNode(value)]), resultOf(SqlNumber, value));

/** `rb_cardinality(b)`: the number of members. */
export const cardinality: Unary<number> = count("rb_cardinality");
/** `rb_min(b)`: the smallest member (in unsigned order), or NULL. */
export const min = <B extends BitmapArg<string>>(
  value: B,
): Expr<Option.Option<number>, TablesOf<B> | PostgresOnly> =>
  make(call("rb_min", [bitmapNode(value)]), nullable(SqlInt));
/** `rb_max(b)`: the largest member (in unsigned order), or NULL. */
export const max = <B extends BitmapArg<string>>(
  value: B,
): Expr<Option.Option<number>, TablesOf<B> | PostgresOnly> =>
  make(call("rb_max", [bitmapNode(value)]), nullable(SqlInt));
/** `rb_is_empty(b)`. */
export const isEmpty: Unary<boolean> = (value) =>
  make(call("rb_is_empty", [bitmapNode(value)]), resultOf(SqlBoolean, value));

/** `rb_to_array(b)`: the members as an integer array. */
export const toArray: Unary<ReadonlyArray<number>> = (value) =>
  make(call("rb_to_array", [bitmapNode(value)]), resultOf(Schema.Array(SqlInt), value));

type PairCount = <A extends BitmapArg<string>, B extends BitmapArg<string>>(
  a: A,
  b: B,
) => Expr<NullIf<TypeOf<A> | TypeOf<B>, number>, TablesOf<A> | TablesOf<B> | PostgresOnly>;

const pairCount =
  (name: string): PairCount =>
  (firstValue, secondValue) =>
    make(
      call(name, [bitmapNode(firstValue), bitmapNode(secondValue)]),
      resultOf(SqlNumber, firstValue, secondValue),
    );

/** `rb_and_cardinality(a, b)`: the size of the intersection, without building it. */
export const andCardinality: PairCount = pairCount("rb_and_cardinality");
/** `rb_or_cardinality(a, b)`: the size of the union. */
export const orCardinality: PairCount = pairCount("rb_or_cardinality");
/** `rb_xor_cardinality(a, b)`: the size of the symmetric difference. */
export const xorCardinality: PairCount = pairCount("rb_xor_cardinality");
/** `rb_andnot_cardinality(a, b)`: the size of `a - b`. */
export const andNotCardinality: PairCount = pairCount("rb_andnot_cardinality");
/** `rb_jaccard_dist(a, b)`: 1 - |a ∩ b| / |a ∪ b|. */
export const jaccardDistance: PairCount = pairCount("rb_jaccard_dist");

/** `rb_range(b, start, end)`: the members from `start` up to (not including) `end`. */
export const range = <B extends BitmapArg<string>>(
  value: B,
  start: number,
  end: number,
): Expr<NullIf<TypeOf<B>, Bitmap>, TablesOf<B> | PostgresOnly> =>
  bitmap(
    call("rb_range", [
      bitmapNode(value),
      raw(param(start, Schema.Int), "::bigint"),
      raw(param(end, Schema.Int), "::bigint"),
    ]),
    resultOf(codec, value),
  );

/** `rb_range_cardinality(b, start, end)`: how many members are from `start` up to `end`. */
export const rangeCardinality = <B extends BitmapArg<string>>(
  value: B,
  start: number,
  end: number,
): Expr<NullIf<TypeOf<B>, number>, TablesOf<B> | PostgresOnly> =>
  make(
    call("rb_range_cardinality", [
      bitmapNode(value),
      raw(param(start, Schema.Int), "::bigint"),
      raw(param(end, Schema.Int), "::bigint"),
    ]),
    resultOf(SqlNumber, value, start, end),
  );

/** `rb_rank(b, n)`: how many members are at most `secondValue`. */
export const rank = <B extends BitmapArg<string>, N extends IntArg<string>>(
  firstValue: B,
  secondValue: N,
): Expr<NullIf<TypeOf<B> | TypeOf<N>, number>, TablesOf<B> | TablesOf<N> | PostgresOnly> =>
  make(
    call("rb_rank", [bitmapNode(firstValue), intNode(secondValue)]),
    resultOf(SqlNumber, firstValue, secondValue),
  );

/** `rb_index(b, n)`: the 0-based position of `secondValue` among the members, or -1. */
export const indexOf = <B extends BitmapArg<string>, N extends IntArg<string>>(
  firstValue: B,
  secondValue: N,
): Expr<NullIf<TypeOf<B> | TypeOf<N>, number>, TablesOf<B> | TablesOf<N> | PostgresOnly> =>
  make(
    call("rb_index", [bitmapNode(firstValue), intNode(secondValue)]),
    resultOf(SqlNumber, firstValue, secondValue),
  );

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

const bitmapAgg =
  (name: string) =>
  <L extends string>(
    expr: Expr<OrNullable<Bitmap>, L>,
  ): Aggregate<Option.Option<Bitmap>, L | PostgresOnly> =>
    // SAFETY: the aggregate decodes a nullable bitmap, as its signature states.
    bitmap<Option.Option<Bitmap>, L | PostgresOnly>(
      call(name, [expr.node]),
      nullable(codec),
      false,
    ) as Aggregate<Option.Option<Bitmap>, L | PostgresOnly>;

const countAgg =
  (name: string) =>
  <L extends string>(
    expr: Expr<OrNullable<Bitmap>, L>,
  ): Aggregate<Option.Option<number>, L | PostgresOnly> =>
    // SAFETY: the aggregate decodes a nullable number over the bitmap's tables, as its signature
    // states.
    make(call(name, [expr.node]), nullable(SqlNumber), false) as Aggregate<
      Option.Option<number>,
      L | PostgresOnly
    >;

/** `rb_build_agg(n)`: the bitmap of a group's integers. */
export const buildAgg = <L extends string>(
  expr: Expr<OrNullable<number>, L>,
): Aggregate<Option.Option<Bitmap>, L | PostgresOnly> =>
  // SAFETY: the aggregate decodes a nullable bitmap, as its signature states.
  bitmap<Option.Option<Bitmap>, L | PostgresOnly>(
    call("rb_build_agg", [expr.node]),
    nullable(codec),
    false,
  ) as Aggregate<Option.Option<Bitmap>, L | PostgresOnly>;
/** `rb_or_agg(b)`: the union of a group's bitmaps. */
export const orAgg = bitmapAgg("rb_or_agg");
/** `rb_and_agg(b)`: the intersection of a group's bitmaps. */
export const andAgg = bitmapAgg("rb_and_agg");
/** `rb_xor_agg(b)`: the symmetric difference of a group's bitmaps. */
export const xorAgg = bitmapAgg("rb_xor_agg");
/** `rb_or_cardinality_agg(b)`: the size of the union of a group's bitmaps. */
export const orCardinalityAgg = countAgg("rb_or_cardinality_agg");
/** `rb_and_cardinality_agg(b)`: the size of the intersection of a group's bitmaps. */
export const andCardinalityAgg = countAgg("rb_and_cardinality_agg");
/** `rb_xor_cardinality_agg(b)`: the size of the symmetric difference of a group's bitmaps. */
export const xorCardinalityAgg = countAgg("rb_xor_cardinality_agg");
