/**
 * Reactivity keys: what invalidates a source, and what a write invalidates.
 */
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import type { Keys } from "../../Connection.ts";
import type { Node } from "../../Expr.ts";
import * as Table from "../../Table.ts";

/** @internal On a view: the tables it reads, which are what invalidate it. */
export const SourceKeys: unique symbol = Symbol.for("effect-orm/SourceKeys");

/** The table keys a source is invalidated by: its SQL name, or a view's sources. */
export const sourceKeys = (table: Table.AnyTable): ReadonlyArray<string> => {
  // SAFETY: a view carries its source tables' keys under `SourceKeys`; reading an absent one is
  // `undefined`.
  const keys = (table as { readonly [SourceKeys]?: ReadonlyArray<string> })[SourceKeys];
  if (keys) return keys;
  // Table-valued functions (e.g. `Json.elements`) have no SQL name.
  return Table.meta(table).sqlName === "" ? [] : [Table.qualifiedName(table)];
};

/** `pk = v` or `pk IN (v, ...)` with bound values, or a conjunction containing one. */
export const pinnedIds = (
  pk: Table.AnyColumn,
  node: Node,
): Option.Option<ReadonlyArray<unknown>> => {
  if (!Predicate.isTagged(node, "Raw")) return Option.none();
  const parts = node.parts;
  const isPk = (p?: string | Node) =>
    Predicate.isTagged(p, "Column") && p.table === pk.table && p.name === pk.name;
  if (parts.length === 3 && isPk(parts[0]) && parts[1] === " = ") {
    const v = parts[2];
    return Predicate.isTagged(v, "Param") ? Option.some([v.value]) : Option.none();
  }
  if (isPk(parts[0]) && parts[1] === " IN (" && parts[parts.length - 1] === ")") {
    // `v0, ", ", v1, ...` between the parentheses.
    const list = parts.slice(2, -1);
    if (!list.every((p, i) => i % 2 === 0 || p === ", ")) return Option.none();
    return Option.all(
      list
        .filter((_, i) => i % 2 === 0)
        .map((v) => (Predicate.isTagged(v, "Param") ? Option.some(v.value) : Option.none())),
    );
  }
  // `and(...)` renders as "(", p1, " AND ", p2, ..., ")".
  if (parts[0] === "(" && parts[parts.length - 1] === ")" && parts[2] === " AND ") {
    // The first term that pins the ids; none once a term is not a predicate.
    const terms = parts.slice(1, -1).filter((_, i) => i % 2 === 0);
    return Option.flatten(
      Array.findFirst(terms, (p) => {
        if (Predicate.isString(p)) return Option.some(Option.none());
        const ids = pinnedIds(pk, p);
        return Option.isSome(ids) ? Option.some(ids) : Option.none();
      }),
    );
  }
  return Option.none();
};

/** Keys a write invalidates: its table, and rows when `ids` names them. */
export const writeKeys = (
  table: Table.AnyTable,
  ids: Option.Option<ReadonlyArray<unknown>> = Option.none(),
): Keys => {
  const name = Table.qualifiedName(table);
  return Option.match(ids, { onNone: () => [name], onSome: (pinned) => ({ [name]: pinned }) });
};

/** Options for `.reactive()` and `.reactiveMailbox()`. */
export interface ReactiveOptions {
  /**
   * The `Reactivity` keys to listen to. Defaults to the SQL names of the
   * tables the query reads (a view's are the tables it reads). Row keys look
   * like `["users:1"]`, and only writes that pin that primary key value
   * (`where(eq(users.id, 1))`, inserts that give the id) invalidate them.
   */
  readonly keys?: Keys;
}
