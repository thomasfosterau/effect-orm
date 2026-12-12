/**
 * Foreign-key resolution for annotation-driven columns: a `resolveReference`
 * hook that maps a `{ table, column }` name pair to the column thunk
 * `.references()` takes.
 *
 * @module References
 */

import type { ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import type { DbColumnReference } from "./Annotation.ts";
import { DerivationError } from "./internal/derivationError.ts";

/**
 * A name-keyed registry of foreign-key targets, and the lazy resolver
 * `Derive.deriveColumnsWith`'s `resolveReference` hook expects.
 *
 * `resolve` never reads the registry, so a reference may be resolved before
 * its target table's module has loaded; forcing the returned thunk reads it,
 * and that happens only when the migrator or a query renders the foreign key.
 */
export interface ReferenceRegistry {
  /**
   * Register a table as a foreign-key target, under its SQL name (what a
   * `references.table` annotation names). Call it once, right after the
   * table is declared.
   */
  readonly register: (table: Table.AnyTable) => void;
  /**
   * Resolve a `references` annotation to the target column, as the thunk
   * `.references()` takes. Forcing it for an unregistered table, or a column
   * the table lacks, throws {@link DerivationError}.
   */
  readonly resolve: (reference: DbColumnReference) => () => ColumnRef<unknown>;
}

/** A fresh registry: each owns its own name → table map. */
export const makeReferenceRegistry = (): ReferenceRegistry => {
  const targets = MutableHashMap.empty<string, Table.AnyTable>();
  return {
    register: (table) => {
      MutableHashMap.set(targets, Table.getName(table), table);
    },
    resolve: (reference) => () => {
      const table = MutableHashMap.get(targets, reference.table);
      if (Option.isNone(table)) {
        throw new DerivationError({
          message:
            `no foreign-key target registered for table '${reference.table}' ` +
            `— call register(${reference.table}) in its table module`,
        });
      }
      // By property key, then by SQL name.
      return Option.getOrElse(Table.column(table.value, reference.column), () => {
        throw new DerivationError({
          message: `table '${reference.table}' has no column '${reference.column}'`,
        });
      });
    },
  };
};
