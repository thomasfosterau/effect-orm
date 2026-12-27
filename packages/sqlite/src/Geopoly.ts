/**
 * Geopoly: polygons in a plane, indexed by an R*Tree. Compiled into
 * `node:sqlite` (`SQLITE_ENABLE_GEOPOLY`); not every SQLite build has it.
 *
 *     const zones = Geopoly.table("zones", { name: Column.text() })
 *     const app = Database.make("app", Geopoly.extension, zones)
 *
 *     db.insert(zones).values({ name: "a", shape: [[0, 0], [10, 0], [10, 10], [0, 10]] })
 *     db.select({ name: zones.name, area: Geopoly.area(zones.shape) })
 *       .from(zones)
 *       .where(Geopoly.containsPoint(zones.shape, 5, 5))
 *
 * A Geopoly table's `shape` column (`_shape` in SQL) holds the polygon,
 * decoded as its vertices, counter-clockwise. Its other columns are
 * auxiliary: stored, not indexed. A polygon argument is an expression or the
 * vertices themselves.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import * as Option from "effect/Option";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Requirement, Table } from "@thomasfosterau/effect-orm";
import {
  type AnyColumnBuilder,
  type ColumnBuilder,
  custom,
} from "@thomasfosterau/effect-orm/Column";
import { Dialect } from "@thomasfosterau/effect-orm";
import {
  type Aggregate,
  type Expr,
  isExpr,
  make,
  param,
  raw,
  SqlBoolean,
  SqlNumber,
  type OrNullable,
  nullable,
} from "@thomasfosterau/effect-orm/Expr";
import { integer } from "./internal/custom.ts";
import * as Extension from "./Extension.ts";
import { call, list, type Num, type TablesOf } from "./internal/fn.ts";
import * as VirtualTable from "./VirtualTable.ts";
import * as Record from "effect/Record";

const quote = Dialect.sqlite.quote;

/** A vertex: `[x, y]`. */
export type Point = readonly [x: number, y: number];
/**
 * A polygon: its vertices, counter-clockwise. Geopoly returns the first
 * vertex again at the end; when you write one, it is added if missing.
 */
export type Polygon = ReadonlyArray<Point>;

/** The polygon with its first vertex repeated at the end, as Geopoly wants it. */
const close = (p: Polygon): Polygon => {
  const first = p[0];
  const last = p[p.length - 1];
  return first && last && (first[0] !== last[0] || first[1] !== last[1]) ? [...p, first] : p;
};

const Vertices = Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite]));

/** A polygon as Geopoly's JSON text. Encoding closes it (repeats the first vertex). */
export const PolygonFromJson: Schema.Codec<Polygon, string> = Schema.fromJsonString(Vertices).pipe(
  Schema.decodeTo(
    Schema.toType(Vertices),
    SchemaTransformation.transform<Polygon, Polygon>({ decode: (p) => p, encode: close }),
  ),
);
/** The type `PolygonFromJson` decodes to. */
export type PolygonFromJson = typeof PolygonFromJson.Type;

const Json = nullable(PolygonFromJson);

/** A polygon argument: an expression, or the vertices. */
export type Operand<L extends string = string> = Expr<OrNullable<Polygon>, L> | Polygon;

const operand = (p: Operand) => (isExpr(p) ? p.node : param(jsonText(close(p)), Schema.String));

/** A polygon result: Geopoly's binary form, selected as JSON so it decodes to vertices. */
const polygonResult = <T, L extends string>(
  node: ReturnType<typeof call>,
): Expr<T, L | SqliteOnly> => ({
  ...make<T, L>(node, Json),
  selectNode: raw("geopoly_json(", node, ")"),
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const shapeColumn = () => custom("", PolygonFromJson).named("_shape");

type Columns<B> = Omit<
  { readonly rowid: ReturnType<typeof rowid>; readonly shape: ReturnType<typeof shapeColumn> },
  keyof B
> &
  B;

const rowid = () => integer().autoIncrement();

type TableFn = <
  const Name extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  name: Name,
  auxiliary?: B,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, Columns<B>>, "geopoly">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  // SAFETY: no auxiliary columns is the empty record.
  (name, auxiliary = {} as never) => {
    const names = VirtualTable.columnNames(auxiliary);
    // SAFETY: the table has the `shape` column declared above.
    const table = VirtualTable.make(name, {
      extension,
      module: "geopoly",
      columns: { rowid: rowid(), shape: shapeColumn(), ...auxiliary },
      args: Record.values(names).map(quote),
      copyColumns: ["_shape", ...Record.values(names)],
      rowid: true,
    }) as { shape: { node: ReturnType<typeof call>; selectNode?: unknown } };
    // `_shape` reads as a blob: select it as JSON.
    Object.assign(table.shape, { selectNode: raw("geopoly_json(", table.shape.node, ")") });
    // SAFETY: the table is built from the declared columns, named `name`, as `TableFn` states.
    return table as never;
  };

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

type L2<A, B> = TablesOf<A> | TablesOf<B>;

/** `geopoly_overlap(a, b)`: the polygons overlap. Uses the index on a table's `shape`. */
export const overlap = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
): Expr<Option.Option<boolean>, L2<A, B> | SqliteOnly> =>
  make(raw("geopoly_overlap(", operand(a), ", ", operand(b), ")"), nullable(SqlBoolean));

/** `geopoly_within(a, b)`: `a` lies inside `b`. Uses the index on a table's `shape`. */
export const within = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
): Expr<Option.Option<boolean>, L2<A, B> | SqliteOnly> =>
  make(raw("geopoly_within(", operand(a), ", ", operand(b), ")"), nullable(SqlBoolean));

/** `geopoly_area(p)`. NULL for something that isn't a polygon. */
export const area = <P extends Operand>(
  p: P,
): Expr<Option.Option<number>, TablesOf<P> | SqliteOnly> =>
  make(raw("geopoly_area(", operand(p), ")"), nullable(SqlNumber));

/** `geopoly_contains_point(p, x, y)`: the point is inside `p` (or on its edge). */
export const containsPoint = <P extends Operand, X extends Num, Y extends Num>(
  p: P,
  x: X,
  y: Y,
): Expr<Option.Option<boolean>, TablesOf<P> | TablesOf<X> | TablesOf<Y> | SqliteOnly> =>
  make(raw("geopoly_contains_point(", operand(p), ", ", list([x, y]), ")"), nullable(SqlBoolean));

/** `geopoly_bbox(p)`: the polygon's bounding box, as a polygon. */
export const bbox = <P extends Operand>(
  p: P,
): Expr<Option.Option<Polygon>, TablesOf<P> | SqliteOnly> =>
  polygonResult(raw("geopoly_bbox(", operand(p), ")"));

/** `geopoly_group_bbox(p)`: the bounding box of every polygon in the group. */
export const groupBbox = <P extends Operand>(
  p: P,
): Aggregate<Option.Option<Polygon>, TablesOf<P>> =>
  // SAFETY: the aggregate decodes a nullable polygon, and is never NULL because an argument is.
  ({
    ...polygonResult(raw("geopoly_group_bbox(", operand(p), ")")),
    propagatesNull: false,
  }) as never;

/** `geopoly_ccw(p)`: the polygon with its vertices counter-clockwise. */
export const ccw = <P extends Operand>(
  p: P,
): Expr<Option.Option<Polygon>, TablesOf<P> | SqliteOnly> =>
  polygonResult(raw("geopoly_ccw(", operand(p), ")"));

/**
 * `geopoly_xform(p, a, b, c, d, e, f)`: the affine transform
 * `(x, y) -> (a*x + b*y + e, c*x + d*y + f)` of every vertex.
 */
export const xform = <P extends Operand>(
  p: P,
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
): Expr<Option.Option<Polygon>, TablesOf<P> | SqliteOnly> =>
  polygonResult(raw("geopoly_xform(", operand(p), ", ", list([a, b, c, d, e, f]), ")"));

/** `geopoly_regular(x, y, r, n)`: a regular polygon of `n` sides (3 to 1000) about (x, y). */
export const regular = <X extends Num, Y extends Num, R extends Num>(
  x: X,
  y: Y,
  radius: R,
  sides: number,
): Expr<Option.Option<Polygon>, TablesOf<X> | TablesOf<Y> | TablesOf<R> | SqliteOnly> =>
  polygonResult(call("geopoly_regular", [x, y, radius, sides]));

/** `geopoly_svg(p, ...attributes)`: an SVG `<polyline>` of the polygon. */
export const svg = <P extends Operand>(
  p: P,
  ...attributes: ReadonlyArray<string>
): Expr<Option.Option<string>, TablesOf<P> | SqliteOnly> =>
  make(
    raw(
      "geopoly_svg(",
      operand(p),
      ...attributes.flatMap((a) => [", ", param(a, Schema.String)]),
      ")",
    ),
    nullable(Schema.String),
  );

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** Geopoly, compiled into SQLite. Declare it in a database with Geopoly tables. */
export const extension: Extension.Extension<"geopoly"> = Extension.make("geopoly");

/** A Geopoly virtual table, with its auxiliary columns (and `rowid` and `shape`). */
export const table: TableFn = tableOf(extension);

/**
 * A polygon column of an ordinary table, stored as Geopoly's JSON text, for
 * the functions of this module. It requires `Geopoly.extension`.
 */
export const polygon = (): ColumnBuilder<
  Dialect.With<Requirement.With<typeof PolygonFromJson, "geopoly">, "sqlite">
> =>
  // SAFETY: the column stores the polygon as JSON text and depends on the extension, as the
  // declared builder states.
  custom("TEXT", PolygonFromJson, { dependsOn: [extension] }) as never;
