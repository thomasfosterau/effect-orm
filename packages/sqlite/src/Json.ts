/**
 * SQLite-only JSON functions, typed by the column's schema. The portable
 * functions are in `Json` from `@thomasfosterau/effect-orm`.
 */
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import {
  type ExprTables,
  type ExprType,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  make as makeExpr,
} from "@thomasfosterau/effect-orm/Expr";
import * as Json from "@thomasfosterau/effect-orm/Json";

/** A JSON Merge Patch (RFC 7396) for a `T`: nested partial objects, `null` deletes a key. */
export type MergePatch<T> =
  T extends ReadonlyArray<unknown>
    ? T
    : T extends object
      ? { readonly [K in keyof T]?: MergePatch<T[K]> | (undefined extends T[K] ? null : never) }
      : T;

/**
 * `json_patch`: apply an RFC 7396 merge patch (deep merge; `null` removes a
 * key; arrays are replaced). The patch may only remove optional keys, so the
 * result still matches the schema.
 */
export const patch = <J extends Json.JsonInput>(
  json: J,
  mergePatch: MergePatch<NonNullable<ExprType<J>>>,
): Json.JsonExpr<ExprType<J>, ExprTables<J> | SqliteOnly> => {
  const i = Json.info(json);
  return Json.make(
    raw(
      "json_patch(",
      json.node,
      ", json(",
      param(mergePatch, Schema.fromJsonString(Schema.Unknown)),
      "))",
    ),
    i.kind,
    i.schema,
    i.nullable,
  );
};

/** `json_valid`: the column holds well-formed JSON (useful for data written outside the ORM). */
export const valid = <J extends Json.JsonInput>(json: J): Predicate<ExprTables<J> | SqliteOnly> =>
  makeExpr(raw("json_valid(", json.node, ")"), SqlBoolean);
