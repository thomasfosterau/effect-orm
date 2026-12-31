/**
 * Virtual tables: `CREATE VIRTUAL TABLE name USING module(args)`.
 *
 * A virtual table is a table you query and write like any other (its
 * columns are typed `Column`s) and a schema object the migrator creates
 * after the extension that provides its module. The modules' own modules
 * build them: `Fts5.table`, `Rtree.table`, `Geopoly.table`,
 * `SqliteVec.table`, `Spellfix1.table`. `make` is for any other module:
 *
 *     const words = VirtualTable.make("words", {
 *       extension: Extensions.fts4,
 *       module: "fts4",
 *       columns: { word: Column.text() },
 *       args: ["word"],
 *     })
 *
 * A changed definition is migrated by copying the rows out, recreating the
 * table and copying them back (`copy: "rows"`), by recreating it when its
 * `after` statements fill it again (`copy: "rebuild"`, for an FTS5 index of
 * another table), or by recreating it empty (`copy: "none"`).
 */
import { Table, type Requirement, SchemaObject } from "@thomasfosterau/effect-orm";
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import type { AnyExtension } from "./Extension.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";

export const TypeId: unique symbol = Symbol.for("effect-orm/sqlite/VirtualTable");
export type TypeId = typeof TypeId;

/** How a changed virtual table keeps its rows. */
export type Copy = "rows" | "rebuild" | "none";

/** What the migrator stores for a virtual table. */
export interface VirtualTableDefinition {
  readonly module: string;
  readonly args: ReadonlyArray<string>;
  /** Columns copied when the table is recreated. */
  readonly columns: ReadonlyArray<string>;
  /** Whether the rowid is copied too (it isn't one of `columns`). */
  readonly rowid: boolean;
  readonly copy: Copy;
  /** Statements run after `CREATE VIRTUAL TABLE` (e.g. triggers that keep it in sync). */
  readonly after: ReadonlyArray<string>;
  /** Statements run before `DROP TABLE` (dropping what `after` created). */
  readonly drop: ReadonlyArray<string>;
}

export interface VirtualTableConfig {
  readonly module: string;
  readonly extension: AnyExtension;
}

/** A virtual table: a table of SQLite, and a schema object that needs its extension. */
export type VirtualTable<
  Name extends string,
  Cols,
  Ext extends string,
  Extra = unknown,
> = Table.OfDialect<Requirement.With<Table.Table<Name, Cols>, Ext>, "sqlite"> &
  SchemaObject.SchemaObject & { readonly [TypeId]: VirtualTableConfig } & Extra;

export const isVirtualTable = (
  input: unknown,
): input is Table.AnyTable & { readonly [TypeId]: VirtualTableConfig } =>
  Predicate.isObjectOrArray(input) && TypeId in input;

export interface Options<B, Ext extends AnyExtension> {
  /** The extension that provides the module. */
  readonly extension: Ext;
  readonly module: string;
  /** The columns, typed for queries and inserts. */
  readonly columns: B;
  /** The module arguments, as SQL (already quoted). */
  readonly args:
    | ReadonlyArray<string>
    | ((ctx: SchemaObject.SnapshotContext) => ReadonlyArray<string>);
  /** The SQL names of the columns to copy when the table is recreated. Every column by default. */
  readonly copyColumns?: ReadonlyArray<string>;
  /** Copy the rowid when the table is recreated (when no column is the rowid). */
  readonly rowid?: boolean;
  readonly copy?: Copy;
  /** Objects the table needs besides its extension, such as the table an FTS5 index reads. */
  readonly dependsOn?: ReadonlyArray<object>;
  readonly after?: (ctx: SchemaObject.SnapshotContext) => ReadonlyArray<string>;
  readonly drop?: ReadonlyArray<string>;
}

/** The SQL name of each column of `columns`, by key. */
export const columnNames = (
  columns: globalThis.Record<string, AnyColumnBuilder>,
): globalThis.Record<string, string> =>
  Record.fromEntries(
    Record.toEntries(columns).map(([key, anyColumnBuilder]) => [
      key,
      anyColumnBuilder.config.name ?? key,
    ]),
  );

/** The SQL name of each column key, as a lookup. @internal */
export const columnNameOf =
  (columns: globalThis.Record<string, AnyColumnBuilder>) =>
  (key: string): string =>
    columns[key]?.config.name ?? key;

/** A virtual table of any module. */
export const make = <
  const Name extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
  Ext extends AnyExtension,
>(
  name: Name,
  options: Options<B, Ext>,
): VirtualTable<Name, Table.BindColumns<Name, B>, Ext["name"]> => {
  const table = Table.make(name, options.columns);
  const names = Record.values(columnNames(options.columns));
  const definition = SchemaObject.make({
    kind: "virtual_table",
    name,
    snapshot: (ctx) => ({
      dependsOn: Array.dedupe([options.extension, ...(options.dependsOn ?? [])].map(ctx.keyOf)),
      definition: {
        module: options.module,
        args: Predicate.isFunction(options.args) ? options.args(ctx) : options.args,
        columns: options.copyColumns ?? names,
        rowid: options.rowid ?? false,
        copy: options.copy ?? "rows",
        after: options.after?.(ctx) ?? [],
        drop: options.drop ?? [],
      } satisfies VirtualTableDefinition,
    }),
  });
  // Keep the table object itself: its columns know it (`Table.ofColumn`).
  Object.assign(table, definition, {
    [TypeId]: { module: options.module, extension: options.extension },
  });
  // SAFETY: the table is built from the declared columns, named and of the module the signature
  // states.
  return table as never;
};
