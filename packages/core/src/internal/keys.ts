/**
 * Membership tests for batched lookups by key (resolvers, relation loads).
 * Keys that survive JSON unchanged are bound as one parameter, so a batch of
 * any size is one statement text with one parameter; others are listed in
 * `IN (...)` chunks small enough for D1's 100 bound parameters.
 */
import { jsonText } from "./json.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type AnyExpr,
  encoderFor,
  inArray,
  make,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  variant,
} from "../Expr.ts";
import * as P from "effect/Predicate";

/** D1 (and Durable Object SQLite) bind at most 100 parameters per statement. */
const maxParameters = 100;

const safe = (n: number | bigint) =>
  n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER && Number.isInteger(Number(n));

/** An encoded key as JSON and every driver represent it exactly: a string or a safe integer. */
const portableValue = (v: unknown): Option.Option<string | number> =>
  P.isString(v)
    ? Option.some(v)
    : (P.isNumber(v) || P.isBigInt(v)) && safe(v)
      ? Option.some(Number(v))
      : Option.none();

/** A key in the form the single-parameter test carries, if it has one. */
const portable = (column: AnyExpr, key: unknown): Option.Option<string | number> =>
  column.bind === undefined
    ? Option.flatMap(Schema.encodeUnknownOption(encoderFor(column.schema, key))(key), portableValue)
    : Option.none();

/**
 * `column = ANY($1)` with a text array on Postgres (the server types it as
 * the column's array type), `column IN (SELECT value FROM json_each(?))`
 * with a JSON array on SQLite.
 */
const oneParameter = (column: AnyExpr, keys: ReadonlyArray<string | number>): Predicate<string> =>
  make(
    variant({
      postgres: raw(column.node, " = ANY(", param(keys.map(String), Schema.Unknown), ")"),
      sqlite: raw(
        column.node,
        " IN (SELECT value FROM json_each(",
        param(jsonText(keys), Schema.Unknown),
        "))",
      ),
    }),
    SqlBoolean,
  );

/**
 * Predicates that together match the rows whose `column` is one of `keys`:
 * one predicate binding one parameter when every key is portable, otherwise
 * `IN` lists of at most 100 keys less the statement's `otherParameters`
 * each, to run as separate statements. A key falls in exactly one predicate.
 */
export const keyPredicates = (
  column: AnyExpr,
  keys: ReadonlyArray<unknown>,
  otherParameters: () => number,
): ReadonlyArray<Predicate<string>> => {
  const encoded = Option.all(keys.map((k) => portable(column, k)));
  if (Option.isSome(encoded)) return [oneParameter(column, encoded.value)];
  const size = Math.max(1, maxParameters - otherParameters());
  const chunks: Array<Predicate<string>> = [];
  for (let i = 0; i < keys.length; i += size)
    // SAFETY: the keys are values of `column`.
    chunks.push(inArray(column, keys.slice(i, i + size) as ReadonlyArray<any>));
  return chunks;
};
