/**
 * A table named inside a `sql` fragment. `Expr.ts` can't import `Table.ts`,
 * which is built on it, so the symbols that mark a table live here.
 */
import type { SubqueryNode } from "../Expr.ts";
import type { AnyTable } from "../Table.ts";
import { definedKeys } from "./defined.ts";
import * as Predicate from "effect/Predicate";

export const TableTypeId: unique symbol = Symbol.for("effect-orm/Table");
export type TableTypeId = typeof TableTypeId;

/** @internal On a view: the tables it reads, which are what invalidate it. */
export const SourceKeys: unique symbol = Symbol.for("effect-orm/SourceKeys");

/** Whether a source names what invalidates it, as a view does. */
export const hasSourceKeys = <T extends AnyTable>(
  table: T,
): table is T & { readonly [SourceKeys]: ReadonlyArray<string> } => SourceKeys in table;

export const isTable = (u: unknown): u is AnyTable =>
  Predicate.isObjectOrArray(u) && TableTypeId in u;

/**
 * A table's quoted, namespace-qualified name, which reads the table: what a
 * fragment is in depends on it. An alias or a subquery source gives its name.
 */
export const tableRef = (table: AnyTable): SubqueryNode => {
  const m = table[TableTypeId];
  // Under an alias, and for a source that is not a table, only the name is in scope.
  if (m.source !== undefined)
    return { _tag: "Subquery", render: (c) => c.quote(m.name), sources: [] };
  const aliased = m.name !== m.sqlName;
  const prefix = m.namespace === undefined ? "" : `${m.namespace}.`;
  return {
    _tag: "Subquery",
    render: (c) =>
      aliased || m.namespace === undefined
        ? c.quote(m.name)
        : `${c.quote(m.namespace)}.${c.quote(m.name)}`,
    sources: [`${prefix}${m.sqlName}`],
    ...definedKeys({ keys: hasSourceKeys(table) ? table[SourceKeys] : undefined }),
  };
};
