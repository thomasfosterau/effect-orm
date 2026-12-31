/**
 * Reactivity keys: what invalidates a source, and what a write invalidates.
 */
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import type { Keys } from "../../Connection.ts";
import type { Node } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import { hasSourceKeys, SourceKeys } from "../table-ref.ts";

export { SourceKeys } from "../table-ref.ts";

/** The table keys a source is invalidated by: its SQL name, or a view's sources. */
export const sourceKeys = (table: Table.AnyTable): ReadonlyArray<string> => {
  if (hasSourceKeys(table)) return table[SourceKeys];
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
  const isPk = (part?: string | Node) =>
    Predicate.isTagged(part, "Column") && part.table === pk.table && part.name === pk.name;
  if (parts.length === 3 && isPk(parts[0]) && parts[1] === " = ") {
    const part = parts[2];
    return Predicate.isTagged(part, "Param") ? Option.some([part.value]) : Option.none();
  }
  if (isPk(parts[0]) && parts[1] === " IN (" && parts[parts.length - 1] === ")") {
    // `v0, ", ", v1, ...` between the parentheses.
    const list = parts.slice(2, -1);
    if (!list.every((part, index) => index % 2 === 0 || part === ", ")) return Option.none();
    return Option.all(
      list
        .filter((_, index) => index % 2 === 0)
        .map((value) =>
          Predicate.isTagged(value, "Param") ? Option.some(value.value) : Option.none(),
        ),
    );
  }
  // `and(...)` renders as "(", p1, " AND ", p2, ..., ")", and one predicate as "(", p1, ")".
  if (
    parts[0] === "(" &&
    parts[parts.length - 1] === ")" &&
    (parts.length === 3 || parts[2] === " AND ")
  ) {
    // The first term that pins the ids; none once a term is not a predicate.
    const terms = parts.slice(1, -1).filter((_, index) => index % 2 === 0);
    return Option.flatten(
      Array.findFirst(terms, (term) => {
        if (Predicate.isString(term)) return Option.some(Option.none());
        const ids = pinnedIds(pk, term);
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
