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

export const isTable = (input: unknown): input is AnyTable =>
  Predicate.isObjectOrArray(input) && TableTypeId in input;

/**
 * A table's quoted, namespace-qualified name, which reads the table: what a
 * fragment is in depends on it. An alias or a subquery source gives its name.
 */
export const tableRef = (table: AnyTable): SubqueryNode => {
  const tableEntry = table[TableTypeId];
  // Under an alias, and for a source that is not a table, only the name is in scope.
  if (tableEntry.source !== undefined)
    return { _tag: "Subquery", render: (compiler) => compiler.quote(tableEntry.name), sources: [] };
  const aliased = tableEntry.name !== tableEntry.sqlName;
  const prefix = tableEntry.namespace === undefined ? "" : `${tableEntry.namespace}.`;
  return {
    _tag: "Subquery",
    render: (compiler) =>
      aliased || tableEntry.namespace === undefined
        ? compiler.quote(tableEntry.name)
        : `${compiler.quote(tableEntry.namespace)}.${compiler.quote(tableEntry.name)}`,
    sources: [`${prefix}${tableEntry.sqlName}`],
    ...definedKeys({ keys: hasSourceKeys(table) ? table[SourceKeys] : undefined }),
  };
};
