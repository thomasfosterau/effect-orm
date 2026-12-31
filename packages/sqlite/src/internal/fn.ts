/** @internal Helpers for typed SQL function calls. */
import * as Predicate from "effect/Predicate";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import {
  type AnyCodec,
  type Expr,
  isExpr,
  type Node,
  type NullableIf,
  type OrNullable,
  param,
  raw,
} from "@thomasfosterau/effect-orm/Expr";
import { Float } from "@thomasfosterau/effect-orm/internal/float";

/** A number argument: an expression, or a value sent as a parameter. */
export type Num<L extends string = string> = Expr<OrNullable<number>, L> | number;
/** A text argument. */
export type Text<L extends string = string> = Expr<OrNullable<string>, L> | string;
/** A blob argument. */
export type Blob<L extends string = string> = Expr<OrNullable<Uint8Array>, L> | Uint8Array;
/** Any argument. */
export type Arg = Expr<any, string> | string | number | bigint | Uint8Array | boolean;

export type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
export type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
/** `T`, or `Option<T>` when any of `Inputs` can be NULL. */
export type NullIf<Inputs, T> = NullableIf<Inputs, T>;

// SAFETY: widens `Uint8Array`'s schema to the untyped codec expressions take.
const Bytes: AnyCodec = Schema.Uint8Array as never;

export const node = (value: Arg): Node => {
  if (isExpr(value)) return value.node;
  return Match.value(value).pipe(
    Match.when(Match.number, (count) => param(count, Float)),
    Match.when(Match.bigint, (count) => param(count, Schema.BigInt)),
    Match.when(Match.boolean, (flag) => param(flag ? 1 : 0, Schema.Int)),
    Match.when(Match.string, (text) => param(text, Schema.String)),
    Match.orElse((bytes) => param(bytes, Bytes)),
  );
};

/** `arg, ...`: arguments, comma separated. */
export const list = (args: ReadonlyArray<Arg | Node>): Node => {
  const parts: Array<string | Node> = [];
  args.forEach((arg, index) => {
    if (index) parts.push(", ");
    const isNode = !isExpr(arg) && Predicate.hasProperty(arg, "_tag");
    // SAFETY: what is not a node is an argument: an expression or a plain value.
    parts.push(isNode ? arg : node(arg as Arg));
  });
  return raw(...parts);
};

/** `name(arg, ...)`. */
export const call = (name: string, args: ReadonlyArray<Arg | Node>): Node =>
  raw(`${name}(`, list(args), ")");
