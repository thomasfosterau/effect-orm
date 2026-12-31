/**
 * SQLite-only JSON functions, typed by the column's schema. The portable
 * functions are in `Json` from `@thomasfosterau/effect-orm`.
 */
import * as Option from "effect/Option";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import {
  type ExprTables,
  type ExprType,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
  variant,
  make as makeExpr,
  nullable,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Json from "@thomasfosterau/effect-orm/Json";
import * as Table from "@thomasfosterau/effect-orm/Table";
import { Dialect } from "@thomasfosterau/effect-orm";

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
  const jsonInfo = Json.info(json);
  return Json.make(
    raw(
      "json_patch(",
      json.node,
      ", json(",
      param(mergePatch, Schema.fromJsonString(Schema.Unknown)),
      "))",
    ),
    jsonInfo.kind,
    jsonInfo.schema,
    jsonInfo.nullable,
  );
};

/** `json_valid`: the column holds well-formed JSON (useful for data written outside the ORM). */
export const valid = <J extends Json.JsonInput>(json: J): Predicate<ExprTables<J> | SqliteOnly> =>
  makeExpr(raw("json_valid(", json.node, ")"), resultOf(SqlBoolean, json));

/** What `json_tree` reports for each node. */
export type NodeType = "null" | "true" | "false" | "integer" | "real" | "text" | "array" | "object";

const treeFields = {
  /** The node's key in its parent: a property name, an array index, or none at the root. */
  key: nullable(Schema.Union([Schema.String, SqlInt])),
  /** A scalar's value (booleans as 1 / 0); none for arrays and objects. */
  atom: nullable(Schema.Union([Schema.String, SqlNumber])),
  type: Schema.Literals(["null", "true", "false", "integer", "real", "text", "array", "object"]),
  id: SqlInt,
  /** The parent node's `id`, or none at the root. */
  parent: nullable(SqlInt),
  /** The node's path from the root: `$.tags[0]`. */
  fullkey: Schema.String,
  /** The parent's path. */
  path: Schema.String,
};

/** The columns of a `json_tree` source. */
export interface TreeRow {
  readonly key: Option.Option<string | number>;
  readonly atom: Option.Option<string | number>;
  readonly type: NodeType;
  readonly id: number;
  readonly parent: Option.Option<number>;
  readonly fullkey: string;
  readonly path: string;
}

/**
 * `json_tree`: every node of a JSON document, depth first, as a source to
 * join (SQLite only; compiling it for Postgres throws). Unlike
 * `Json.elements` / `Json.entries` it walks nested arrays and objects.
 *
 *     const node = Json.tree(posts.meta, "node")
 *     db.select({ path: node.fullkey, atom: node.atom })
 *       .from(posts)
 *       .crossJoin(node)
 *       .where(eq(node.type, "text"))
 */
export const tree = <J extends Json.JsonInput, const A extends string>(
  json: J,
  alias: A,
): Json.Source<A, Table.DerivedColumns<A, TreeRow>, ExprTables<J>> =>
  // The dependency on `json`'s tables is in the type only, as for `Json.elements`.
  // SAFETY: the table is built from `json_tree`'s columns, named by the alias, as the signature
  // states.
  Table.unsafeMakeDerived(alias, treeFields, {
    sqlName: "",
    source: variant({
      sqlite: raw("json_tree(", json.node, `) AS ${Dialect.sqlite.quote(alias)}`),
    }),
  }) as never;
