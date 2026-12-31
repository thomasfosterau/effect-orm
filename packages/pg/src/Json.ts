/**
 * Postgres-only JSON operators, typed by the column's schema. The portable
 * functions (paths, updates, building, aggregation, `elements` / `entries`)
 * are in `Json` from `@thomasfosterau/effect-orm`.
 *
 *     Pg.Json.contains(users.profile, { tags: ["admin"] })  // profile @> '{"tags":["admin"]}'
 *     Pg.Json.hasKey(users.profile, "nickname")             // profile ? 'nickname'
 *     Pg.Json.pathExists(users.profile, "$.pets[*] ? (@.kind == $kind)", { kind: "cat" })
 *
 * Containment and key existence need `jsonb` (they do not exist for `json`),
 * which the types enforce. Patterns are written in the document's type; they
 * are sent as JSON as they are (they are not encoded with the schema, which
 * cannot encode a partial document), so use the stored form for values the
 * schema transforms.
 */
import type { Nullish } from "@thomasfosterau/effect-orm/internal/wire";
import * as Option from "effect/Option";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import * as Schema from "effect/Schema";
import {
  type AnyCodec,
  type ExprTables,
  type ExprType,
  type Node,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  make as makeExpr,
  type Expr,
  type NonNull,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Json from "@thomasfosterau/effect-orm/Json";

/** A JSON value that `@>` can find inside a `T`: any part of it, arrays matching a subset of elements. */
export type Containable<T> = T extends Nullish
  ? T
  : T extends ReadonlyArray<infer E>
    ? ReadonlyArray<Containable<E>>
    : T extends object
      ? { readonly [K in keyof T]?: Containable<T[K]> }
      : T;

/** What `?` tests on a `T`: object keys, or string elements of an array. */
export type KeyOf<T> =
  NonNull<T> extends infer O
    ? O extends ReadonlyArray<infer E>
      ? Extract<E, string>
      : O extends object
        ? keyof O & string
        : never
    : never;

const jsonbParam = (value: unknown): Node =>
  raw(param(value, Schema.fromJsonString(Schema.Unknown)), "::jsonb");

const predicate = <Tables extends string>(node: Node, json: unknown): Predicate<Tables> =>
  makeExpr(node, resultOf(SqlBoolean, json));

/** `json @> pattern`: the document contains the pattern (`jsonb` only). */
export const contains = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  pattern: Containable<ExprType<J>>,
): Predicate<ExprTables<J>> =>
  predicate(raw("(", json.node, " @> ", jsonbParam(pattern), ")"), json);

/** `json <@ document`: the document contains the column's value (`jsonb` only). */
export const containedBy = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  document: NonNull<ExprType<J>>,
): Predicate<ExprTables<J>> =>
  predicate(raw("(", json.node, " <@ ", jsonbParam(document), ")"), json);

const textArray = (keys: ReadonlyArray<string>): Node => {
  const parts: Array<string | Node> = ["ARRAY["];
  keys.forEach((key, index) => parts.push(index ? ", " : "", param(key, Schema.String)));
  parts.push("]::text[]");
  return raw(...parts);
};

/** `json ? key`: the object has the key, or the array has the string (`jsonb` only). */
export const hasKey = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  key: KeyOf<ExprType<J>>,
): Predicate<ExprTables<J>> =>
  predicate(raw("(", json.node, " ? ", param(key, Schema.String), "::text)"), json);

/** `json ?| keys`: any of the keys exist (`jsonb` only). */
export const hasAnyKey = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  keys: ReadonlyArray<KeyOf<ExprType<J>>>,
): Predicate<ExprTables<J>> => predicate(raw("(", json.node, " ?| ", textArray(keys), ")"), json);

/** `json ?& keys`: all of the keys exist (`jsonb` only). */
export const hasAllKeys = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  keys: ReadonlyArray<KeyOf<ExprType<J>>>,
): Predicate<ExprTables<J>> => predicate(raw("(", json.node, " ?& ", textArray(keys), ")"), json);

/**
 * `json || patch`: a shallow merge of objects (keys of `patch` win), typed as
 * the column's document. Use it in `update(...).set(...)`.
 */
export const merge = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  patch: Partial<NonNull<ExprType<J>>>,
): Json.JsonExpr<ExprType<J>, ExprTables<J>, "jsonb"> => {
  const jsonInfo = Json.info(json);
  return Json.make(
    raw("(", json.node, " || ", jsonbParam(patch), ")"),
    "jsonb",
    jsonInfo.schema,
    jsonInfo.nullable,
  );
};

/**
 * `jsonb_strip_nulls`: drop object fields whose value is JSON `null`, all
 * the way down. Typed as the column's document, which must allow those
 * fields to be missing.
 */
export const stripNulls = <J extends Json.JsonInput<"jsonb">>(
  json: J,
): Json.JsonExpr<ExprType<J>, ExprTables<J>, "jsonb"> => {
  const jsonInfo = Json.info(json);
  return Json.make(
    raw("jsonb_strip_nulls(", json.node, ")"),
    "jsonb",
    jsonInfo.schema,
    jsonInfo.nullable,
  );
};

// ---------------------------------------------------------------------------
// SQL/JSON path
// ---------------------------------------------------------------------------

/**
 * A SQL/JSON path call. The path and its variables are bound parameters
 * (`$1::jsonpath`, `$2::jsonb`), never spliced into the SQL.
 */
const pathCall = (fn: string, json: Node, path: string, vars?: UnknownFields): Node =>
  raw(
    `${fn}(`,
    json,
    ", ",
    param(path, Schema.String),
    "::jsonpath",
    ...(vars ? [", ", jsonbParam(vars)] : []),
    ")",
  );

/** `jsonb_path_exists`: the SQL/JSON path returns at least one item. */
export const pathExists = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  path: string,
  vars?: UnknownFields,
): Predicate<ExprTables<J>> =>
  predicate(pathCall("jsonb_path_exists", json.node, path, vars), json);

/** `jsonb_path_match`: the result of a SQL/JSON path predicate (`$.age > 30`). */
export const pathMatch = <J extends Json.JsonInput<"jsonb">>(
  json: J,
  path: string,
  vars?: UnknownFields,
): Predicate<ExprTables<J>> => predicate(pathCall("jsonb_path_match", json.node, path, vars), json);

/**
 * `jsonb_path_query_array`: every item the path returns, decoded with
 * `schema` (the path language is not typed, so say what it yields).
 */
export const pathQuery = <J extends Json.JsonInput<"jsonb">, S extends AnyCodec>(
  json: J,
  path: string,
  schema: S,
  vars?: UnknownFields,
): Json.JsonExpr<ReadonlyArray<S["Type"]>, ExprTables<J>, "jsonb"> =>
  Json.make(
    pathCall("jsonb_path_query_array", json.node, path, vars),
    "jsonb",
    Schema.Array(schema),
    Json.info(json).nullable,
  );

/** `jsonb_path_query_first`: the first item the path returns, or `Option.none()`. */
export const pathQueryFirst = <J extends Json.JsonInput<"jsonb">, S extends AnyCodec>(
  json: J,
  path: string,
  schema: S,
  vars?: UnknownFields,
): Json.JsonExpr<Option.Option<S["Type"]>, ExprTables<J>, "jsonb"> =>
  Json.make(pathCall("jsonb_path_query_first", json.node, path, vars), "jsonb", schema, true);

/** Exported for type tests. */
export type { Expr };
