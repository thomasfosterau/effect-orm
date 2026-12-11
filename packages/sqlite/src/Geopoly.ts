/**
 * Geopoly: polygons in a plane, indexed by an R*Tree. Compiled into
 * `node:sqlite` (`SQLITE_ENABLE_GEOPOLY`); not every SQLite build has it.
 *
 *     const geopoly = Geopoly.extension
 *     const zones = geopoly.table("zones", { name: Column.text() })
 *     const app = Database.make("app", geopoly, zones)
 *
 *     db.insert(zones).values({ name: "a", shape: [[0, 0], [10, 0], [10, 10], [0, 10]] })
 *     db.select({ name: zones.name, area: geopoly.area(zones.shape) })
 *       .from(zones)
 *       .where(geopoly.containsPoint(zones.shape, 5, 5))
 *
 * A Geopoly table's `shape` column (`_shape` in SQL) holds the polygon,
 * decoded as its vertices, counter-clockwise. Its other columns are
 * auxiliary: stored, not indexed. A polygon argument is an expression or the
 * vertices themselves.
 */
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Table } from "@thomasfosterau/effect-orm";
import { type AnyColumnBuilder, custom } from "@thomasfosterau/effect-orm/Column";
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
} from "@thomasfosterau/effect-orm/Expr";
import { integer } from "./Column.ts";
import * as Extension from "./Extension.ts";
import { call, list, type NullIf, type Num, type TablesOf, type TypeOf } from "./internal/fn.ts";
import * as VirtualTable from "./VirtualTable.ts";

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

const Vertices = Schema.Array(Schema.Tuple([Schema.Number, Schema.Number]));

/** A polygon as Geopoly's JSON text. Encoding closes it (repeats the first vertex). */
export const PolygonFromJson: Schema.Codec<Polygon, string> = Schema.String.pipe(
  Schema.decodeTo(
    Vertices,
    SchemaTransformation.transform<Polygon, string>({
      decode: (s) => JSON.parse(s) as Polygon,
      encode: (p) => JSON.stringify(close(p)),
    }),
  ),
) as never;

const Json = Schema.NullOr(PolygonFromJson);

/** A polygon argument: an expression, or the vertices. */
export type Operand<L extends string = string> = Expr<Polygon | null, L> | Polygon;

const operand = (p: Operand) =>
  isExpr(p) ? p.node : param(JSON.stringify(close(p)), Schema.String);

/** A polygon result: Geopoly's binary form, selected as JSON so it decodes to vertices. */
const polygon = <T, L extends string>(node: ReturnType<typeof call>): Expr<T, L> => ({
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

type TableFn = <const Name extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: Name,
  auxiliary?: B,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, Columns<B>>, "geopoly">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name, auxiliary = {} as never) => {
    const names = VirtualTable.columnNames(auxiliary);
    const table = VirtualTable.make(name, {
      extension,
      module: "geopoly",
      columns: { rowid: rowid(), shape: shapeColumn(), ...auxiliary },
      args: Object.values(names).map(quote),
      copyColumns: ["_shape", ...Object.values(names)],
      rowid: true,
    }) as unknown as { shape: { node: ReturnType<typeof call>; selectNode?: unknown } };
    // `_shape` reads as a blob: select it as JSON.
    Object.assign(table.shape, { selectNode: raw("geopoly_json(", table.shape.node, ")") });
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
): Expr<boolean | null, L2<A, B>> =>
  make(raw("geopoly_overlap(", operand(a), ", ", operand(b), ")"), SqlBoolean);

/** `geopoly_within(a, b)`: `a` lies inside `b`. Uses the index on a table's `shape`. */
export const within = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
): Expr<boolean | null, L2<A, B>> =>
  make(raw("geopoly_within(", operand(a), ", ", operand(b), ")"), SqlBoolean);

/** `geopoly_area(p)`. NULL for something that isn't a polygon. */
export const area = <P extends Operand>(p: P): Expr<number | null, TablesOf<P>> =>
  make(raw("geopoly_area(", operand(p), ")"), Schema.NullOr(SqlNumber));

/** `geopoly_contains_point(p, x, y)`: the point is inside `p` (or on its edge). */
export const containsPoint = <P extends Operand, X extends Num, Y extends Num>(
  p: P,
  x: X,
  y: Y,
): Expr<boolean | null, TablesOf<P> | TablesOf<X> | TablesOf<Y>> =>
  make(raw("geopoly_contains_point(", operand(p), ", ", list([x, y]), ")"), SqlBoolean);

/** `geopoly_bbox(p)`: the polygon's bounding box, as a polygon. */
export const bbox = <P extends Operand>(p: P): Expr<Polygon | null, TablesOf<P>> =>
  polygon(raw("geopoly_bbox(", operand(p), ")"));

/** `geopoly_group_bbox(p)`: the bounding box of every polygon in the group. */
export const groupBbox = <P extends Operand>(p: P): Aggregate<Polygon | null, TablesOf<P>> =>
  ({ ...polygon(raw("geopoly_group_bbox(", operand(p), ")")), propagatesNull: false }) as never;

/** `geopoly_ccw(p)`: the polygon with its vertices counter-clockwise. */
export const ccw = <P extends Operand>(p: P): Expr<Polygon | null, TablesOf<P>> =>
  polygon(raw("geopoly_ccw(", operand(p), ")"));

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
): Expr<Polygon | null, TablesOf<P>> =>
  polygon(raw("geopoly_xform(", operand(p), ", ", list([a, b, c, d, e, f]), ")"));

/** `geopoly_regular(x, y, r, n)`: a regular polygon of `n` sides (3 to 1000) about (x, y). */
export const regular = <X extends Num, Y extends Num, R extends Num>(
  x: X,
  y: Y,
  radius: R,
  sides: number,
): Expr<
  NullIf<TypeOf<X> | TypeOf<Y> | TypeOf<R>, Polygon>,
  TablesOf<X> | TablesOf<Y> | TablesOf<R>
> => polygon(call("geopoly_regular", [x, y, radius, sides]));

/** `geopoly_svg(p, ...attributes)`: an SVG `<polyline>` of the polygon. */
export const svg = <P extends Operand>(
  p: P,
  ...attributes: ReadonlyArray<string>
): Expr<string | null, TablesOf<P>> =>
  make(
    raw(
      "geopoly_svg(",
      operand(p),
      ...attributes.flatMap((a) => [", ", param(a, Schema.String)]),
      ")",
    ),
    Schema.NullOr(Schema.String),
  );

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** What `Geopoly.extension` brings: its tables and functions. */
export interface Members {
  /** A Geopoly virtual table, with its auxiliary columns. */
  readonly table: TableFn;
  readonly overlap: typeof overlap;
  readonly within: typeof within;
  readonly area: typeof area;
  readonly containsPoint: typeof containsPoint;
  readonly bbox: typeof bbox;
  readonly groupBbox: typeof groupBbox;
  readonly ccw: typeof ccw;
  readonly xform: typeof xform;
  readonly regular: typeof regular;
  readonly svg: typeof svg;
}

/** Geopoly, compiled into SQLite. Declare it in a database with Geopoly tables. */
export const extension: Extension.Extension<"geopoly", never, Members> = Extension.make("geopoly", {
  members: (extension): Members => ({
    table: tableOf(extension),
    overlap,
    within,
    area,
    containsPoint,
    bbox,
    groupBbox,
    ccw,
    xform,
    regular,
    svg,
  }),
});

/** `Geopoly.extension.table`. */
export const table: TableFn = extension.table;
