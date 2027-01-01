/**
 * Resolves the foreign keys of annotated columns, which name their target by
 * SQL name, to the tables they point at.
 *
 *     export const references = References.make();
 *     const columns = Derive.columnsWith(builders, { resolveReference: references.resolve });
 *
 *     export const users = references.register(Table.make("users", columns(User.fields)));
 */
import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import type { DbColumnReference } from "./Annotation.ts";

/** The tables foreign keys may point at, by SQL name. */
export interface References {
  /** Let foreign keys point at `table`, and return it. */
  readonly register: <T extends Table.AnyTable>(table: T) => T;
  /**
   * The column a reference names, as the thunk `.references(...)` takes. The
   * table may be registered later: it is looked up when the foreign key is
   * first used. A table or column that isn't there throws a
   * `DeclarationError` then.
   */
  readonly resolve: (reference: DbColumnReference) => () => ColumnRef<unknown>;
}

/** An empty registry. */
export const make = (): References => {
  const tables = MutableHashMap.empty<string, Table.AnyTable>();
  return {
    register: (table) => {
      MutableHashMap.set(tables, Table.getName(table), table);
      return table;
    },
    resolve: (reference) => () => {
      const table = Option.getOrElse(MutableHashMap.get(tables, reference.table), () => {
        throw new DeclarationError({
          message: `No table "${reference.table}" is registered for the foreign key to "${reference.table}"."${reference.column}"`,
        });
      });
      return Option.getOrElse(Table.column(table, reference.column), () => {
        throw new DeclarationError({
          message: `The table "${reference.table}" has no column "${reference.column}" for a foreign key to point at`,
        });
      });
    },
  };
};
