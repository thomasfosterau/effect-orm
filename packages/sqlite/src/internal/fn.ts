/** @internal Helpers for typed SQL function calls. */
import * as Schema from "effect/Schema";
import {
  type AnyCodec,
  type Expr,
  isExpr,
  type Node,
  param,
  raw,
} from "@thomasfosterau/effect-orm/Expr";

/** A number argument: an expression, or a value sent as a parameter. */
export type Num<L extends string = string> = Expr<number | null, L> | number;
/** A text argument. */
export type Text<L extends string = string> = Expr<string | null, L> | string;
/** A blob argument. */
export type Blob<L extends string = string> = Expr<Uint8Array | null, L> | Uint8Array;
/** Any argument. */
export type Arg = Expr<any, string> | string | number | bigint | Uint8Array | boolean;

export type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
export type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
/** `T`, or NULL when any of `Inputs` can be. */
export type NullIf<Inputs, T> = null extends Inputs ? T | null : T;

const Bytes: AnyCodec = Schema.Uint8Array as never;

export const node = (value: Arg): Node => {
  if (isExpr(value)) return value.node;
  switch (typeof value) {
    case "number":
      return param(value, Schema.Number);
    case "bigint":
      return param(value, Schema.BigInt);
    case "boolean":
      return param(value ? 1 : 0, Schema.Number);
    case "string":
      return param(value, Schema.String);
    default:
      return param(value, Bytes);
  }
};

/** `arg, ...`: arguments, comma separated. */
export const list = (args: ReadonlyArray<Arg | Node>): Node => {
  const parts: Array<string | Node> = [];
  args.forEach((a, i) => {
    if (i) parts.push(", ");
    const isNode = !isExpr(a) && typeof a === "object" && a !== null && "_tag" in a;
    parts.push(isNode ? (a as Node) : node(a as Arg));
  });
  return raw(...parts);
};

/** `name(arg, ...)`. */
export const call = (name: string, args: ReadonlyArray<Arg | Node>): Node =>
  raw(`${name}(`, list(args), ")");
