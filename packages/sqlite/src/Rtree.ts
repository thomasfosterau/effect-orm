/**
 * R*Tree: spatial indexes of boxes (ranges in 1 to 5 dimensions), compiled
 * into SQLite (`node:sqlite`, D1, libSQL). An R*Tree table is an integer id,
 * a min/max column pair per dimension, and any auxiliary columns:
 *
 *     const placesIndex = Rtree.table(
 *       "places_index",
 *       {
 *         id: Column.integer().autoIncrement(),
 *         minX: Column.real(), maxX: Column.real(),
 *         minY: Column.real(), maxY: Column.real(),
 *         name: Column.text(),
 *       },
 *       { auxiliary: ["name"] },
 *     )
 *     const app = Database.make("app", Rtree.extension, placesIndex)
 *
 *     db.select().from(placesIndex)
 *       .where(Rtree.overlaps(placesIndex, { minX: 0, maxX: 10, minY: 0, maxY: 10 }))
 *
 * The coordinate columns are the columns after the first one that aren't
 * auxiliary, in order: min, max, min, max...
 */
import * as Arr from "effect/Array";
import * as HashSet from "effect/HashSet";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import { and, gte, lte, Table } from "@thomasfosterau/effect-orm";
import type { Predicate } from "@thomasfosterau/effect-orm/Expr";
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { Dialect } from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import * as VirtualTable from "./VirtualTable.ts";
import * as Option from "effect/Option";
import * as R from "effect/Record";

const quote = Dialect.sqlite.quote;

export interface TableOptions<K extends string> {
  /** Columns stored beside the box but not indexed (`+name`), by key. */
  readonly auxiliary?: ReadonlyArray<K>;
  /** `rtree_i32`: store coordinates as 32-bit integers rather than 32-bit floats. */
  readonly int32?: boolean;
}

type TableFn = <const Name extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: Name,
  columns: B,
  options?: TableOptions<Extract<keyof B, string>>,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, B>, "rtree">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name, columns, options = {}) => {
    const nameOf = VirtualTable.columnNameOf(columns);
    const keys = R.keys(columns);
    const auxiliary = HashSet.fromIterable<string>(options.auxiliary ?? []);
    const [id, ...rest] = keys;
    const coordinates = rest.filter((k) => !HashSet.has(auxiliary, k));
    if (id === undefined || HashSet.has(auxiliary, id)) {
      throw new DeclarationError({
        message: `R*Tree table ${name}: the first column must be its integer id`,
      });
    }
    if (coordinates.length < 2 || coordinates.length > 10 || coordinates.length % 2 !== 0) {
      throw new DeclarationError({
        message: `R*Tree table ${name}: needs 1 to 5 min/max column pairs, not ${coordinates.length} columns`,
      });
    }
    const aux = rest.filter((k) => HashSet.has(auxiliary, k));
    // SAFETY: the table is built from the declared columns, named `name`, as `TableFn` states.
    return VirtualTable.make(name, {
      extension,
      module: options.int32 ? "rtree_i32" : "rtree",
      columns,
      args: [
        quote(nameOf(id)),
        ...coordinates.map((k) => quote(nameOf(k))),
        ...aux.map((k) => `+${quote(nameOf(k))}`),
      ],
    }) as never;
  };

type ColumnsOf<T extends Table.AnyTable> = Table.Columns<T>;

/** A box: a value for each coordinate column (both ends of each dimension), by key. */
export type Box<T extends Table.AnyTable> = { readonly [K in keyof ColumnsOf<T>]?: number };

/** The box's coordinate columns, as min/max pairs in the table's column order. */
const pairs = <T extends Table.AnyTable>(table: T, box: Box<T>) => {
  // SAFETY: `Box<T>` holds a number for each coordinate column, by key.
  const bounds = box as Record<string, number>;
  const columns = R.toEntries(Table.getColumns(table)).flatMap(([k, c]) =>
    Option.match(R.get(bounds, k), {
      onNone: () => [],
      onSome: (value) => [[c, value] as const],
    }),
  );
  if (columns.length % 2 !== 0)
    throw new DeclarationError({ message: "R*Tree: a box needs both ends of each dimension" });
  const out: Array<[min: Table.AnyColumn, max: Table.AnyColumn, lo: number, hi: number]> = [];
  for (let i = 0; i < columns.length; i += 2) {
    const [min, lo] = Arr.getUnsafe(columns, i);
    const [max, hi] = Arr.getUnsafe(columns, i + 1);
    out.push([min, max, lo, hi]);
  }
  return out;
};

/** Rows whose box overlaps `box`: each dimension's ranges intersect. */
export const overlaps = <T extends Table.AnyTable>(
  table: T,
  box: Box<T>,
): Predicate<Table.Name<T> | SqliteOnly> =>
  // SAFETY: the comparisons are over the table's columns, so the predicate is over its name.
  and(...pairs(table, box).flatMap(([min, max, lo, hi]) => [gte(max, lo), lte(min, hi)])) as never;

/** Rows whose box lies inside `box`. */
export const within = <T extends Table.AnyTable>(
  table: T,
  box: Box<T>,
): Predicate<Table.Name<T> | SqliteOnly> =>
  // SAFETY: the comparisons are over the table's columns, so the predicate is over its name.
  and(...pairs(table, box).flatMap(([min, max, lo, hi]) => [gte(min, lo), lte(max, hi)])) as never;

/** Rows whose box contains `box`. */
export const contains = <T extends Table.AnyTable>(
  table: T,
  box: Box<T>,
): Predicate<Table.Name<T> | SqliteOnly> =>
  // SAFETY: the comparisons are over the table's columns, so the predicate is over its name.
  and(...pairs(table, box).flatMap(([min, max, lo, hi]) => [lte(min, lo), gte(max, hi)])) as never;

/** R*Tree, compiled into SQLite. Declare it in a database with R*Tree tables. */
export const extension: Extension.Extension<"rtree"> = Extension.make("rtree");

/** An R*Tree virtual table. See `TableOptions`. */
export const table: TableFn = tableOf(extension);
