/**
 * PostGIS: the extension, its columns and its functions. The columns and
 * functions are members of the extension value, `Postgis.extension`, so
 * the extension you declare is the one you take its types from. Each column
 * requires the `postgis` extension, so a table that uses one only type
 * checks in a database that declares it:
 *
 *     const postgis = Postgis.extension
 *     const places = Table.make("places", {
 *       id: Column.integer().autoIncrement(),
 *       name: Column.text(),
 *       at: postgis.point(4326),
 *     })
 *     const app = Database.make("app", postgis, places)
 *
 *     db.select({ name: places.name })
 *       .from(places)
 *       .where(postgis.dwithin(places.at, postgis.makePoint(151.2, -33.9, 4326), 0.1))
 *
 * `Postgis.extension.with({ schema: "extensions" })` has the same members,
 * and its columns depend on the moved extension. `Postgis.point` and the
 * other functions of this module are the members of `Postgis.extension`.
 *
 * Leaving `postgis` out of the database is a type error that names the
 * table and the extension.
 */
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Dialect, Requirement } from "@thomasfosterau/effect-orm";
import type { ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import {
  type Expr,
  isExpr,
  make,
  type Node,
  param,
  raw,
  SqlBoolean,
  SqlNumber,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";

/**
 * Any geometry, as Postgres prints it: hex EWKB. Write one as WKT or EWKT
 * (`Postgis.ewkt("SRID=4326;LINESTRING(0 0, 1 1)")`).
 */
export type Geometry = string & Brand.Brand<"effect-orm/Geometry">;
export const Geometry: Schema.Codec<Geometry, string> = Schema.String.pipe(
  Schema.brand("effect-orm/Geometry"),
);

/** A geometry from its WKT or EWKT text, to write or compare with. */
export const ewkt = (text: string): Geometry => text as Geometry;

/** A point, decoded from a `geometry(Point)` column. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

const hexByte = (hex: string, i: number) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);

/** Decode a hex (E)WKB point. */
const parsePoint = (hex: string): Point | undefined => {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 42) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = hexByte(hex, i);
  const view = new DataView(bytes.buffer);
  const little = bytes[0] === 1;
  const type = view.getUint32(1, little);
  if ((type & 0xffff) !== 1) return undefined;
  const offset = type & 0x20000000 ? 9 : 5;
  if (bytes.length < offset + 16) return undefined;
  return { x: view.getFloat64(offset, little), y: view.getFloat64(offset + 8, little) };
};

const pointCodec = (srid: number): Schema.Codec<Point, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
      SchemaTransformation.transformEffect<Point, string>({
        decode: (hex) => {
          const point = parsePoint(hex);
          return point
            ? Effect.succeed(point)
            : Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a point" }, hex));
        },
        encode: (p) => Effect.succeed(`SRID=${srid};POINT(${p.x} ${p.y})`),
      }),
    ),
  );

type PostgisExtension = Extension.Extension<"postgis", never, unknown>;

/** A `geometry` column, of any geometry or of one `subtype`, optionally with an SRID. */
export type GeometryColumn = (
  subtype?: string,
  srid?: number,
) => ColumnBuilder<Dialect.With<Requirement.With<typeof Geometry, "postgis">, "postgres">>;

const geometryOf =
  (extension: PostgisExtension): GeometryColumn =>
  (subtype, srid) =>
    extension.type(
      subtype === undefined
        ? "geometry"
        : `geometry(${subtype}${srid === undefined ? "" : `, ${srid}`})`,
      Geometry,
      // Drivers that read binary (@effect/sql-pg) can't decode geometry; its text is hex EWKB.
      { readAs: "text" },
    );

/** A `geometry(Point, srid)` column, decoded as `{ x, y }`. */
export type PointColumn = (
  srid?: number,
) => ColumnBuilder<
  Dialect.With<Requirement.With<Schema.Codec<Point, string>, "postgis">, "postgres">
>;

const pointOf =
  (extension: PostgisExtension): PointColumn =>
  (srid = 4326) =>
    extension.type(`geometry(Point, ${srid})`, pointCodec(srid), { readAs: "text" });

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/**
 * A geometry argument: an expression, or a value sent as a parameter. A
 * point or WKT value takes the SRID of the expression it is compared with.
 */
export type Operand<L extends string> = Expr<Geometry | Point | null, L> | Geometry | Point;

type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
type NullIf<Inputs, T> = null extends Inputs ? T | null : T;

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: Array<string | Node> = [`${name}(`];
  args.forEach((a, i) => parts.push(...(i ? [", ", a] : [a])));
  return raw(...parts, ")");
};

/** A value operand, as `geometry`. Without an SRID of its own, it takes `srid`'s. */
const valueNode = (value: Geometry | Point, srid?: Node): Node => {
  const text = typeof value === "string" ? value : `POINT(${value.x} ${value.y})`;
  const node = raw(param(text, Schema.String), "::geometry");
  return srid === undefined || /^SRID=/i.test(text) || !/^[A-Za-z]/.test(text)
    ? node
    : call("ST_SetSRID", [node, call("ST_SRID", [srid])]);
};

const operandNode = (value: Operand<string>): Node =>
  isExpr(value) ? value.node : valueNode(value);

/** Two operands. A value without an SRID takes the SRID of the expression beside it. */
const pairNodes = (a: Operand<string>, b: Operand<string>): [Node, Node] => [
  isExpr(a) ? a.node : valueNode(a, isExpr(b) ? b.node : undefined),
  isExpr(b) ? b.node : valueNode(b, isExpr(a) ? a.node : undefined),
];

/**
 * `ST_DWithin(a, b, distance)`: whether `a` and `b` are within `distance` of
 * each other, in the units of their SRID. It can use a GiST index.
 */
export const dwithin = <A extends Operand<string>, B extends Operand<string>>(
  a: A,
  b: B,
  distance: number,
): Expr<NullIf<TypeOf<A> | TypeOf<B>, boolean>, TablesOf<A> | TablesOf<B> | PostgresOnly> =>
  make(call("ST_DWithin", [...pairNodes(a, b), param(distance, Schema.Number)]), SqlBoolean);

/** `ST_Distance(a, b)`, in the units of their SRID. */
export const distance = <A extends Operand<string>, B extends Operand<string>>(
  a: A,
  b: B,
): Expr<NullIf<TypeOf<A> | TypeOf<B>, number>, TablesOf<A> | TablesOf<B> | PostgresOnly> =>
  make(call("ST_Distance", pairNodes(a, b)), Schema.NullOr(SqlNumber));

/** `ST_SetSRID(ST_MakePoint(x, y), srid)`: a point, as a value to compare with. */
export const makePoint = (x: number, y: number, srid = 4326): Expr<Point, PostgresOnly> => {
  const node = call("ST_SetSRID", [
    call("ST_MakePoint", [param(x, Schema.Number), param(y, Schema.Number)]),
    param(srid, Schema.Number),
  ]);
  // Selected as text (hex EWKB), which every driver can read.
  return { ...make<Point>(node, pointCodec(srid)), selectNode: raw("CAST(", node, " AS text)") };
};

/** `ST_AsText(g)`: the geometry as WKT. */
export const asText = <A extends Operand<string>>(
  g: A,
): Expr<NullIf<TypeOf<A>, string>, TablesOf<A> | PostgresOnly> =>
  make(call("ST_AsText", [operandNode(g)]), Schema.NullOr(Schema.String));

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** What `Postgis.extension` brings: its column types and functions. */
export interface Members {
  /** A `geometry` column, of any geometry or of one `subtype`, optionally with an SRID. */
  readonly geometry: GeometryColumn;
  /** A `geometry(Point, srid)` column (SRID 4326 by default), decoded as `{ x, y }`. */
  readonly point: PointColumn;
  /** `ST_DWithin(a, b, distance)`. See `dwithin`. */
  readonly dwithin: typeof dwithin;
  /** `ST_Distance(a, b)`. See `distance`. */
  readonly distance: typeof distance;
  /** `ST_SetSRID(ST_MakePoint(x, y), srid)`. See `makePoint`. */
  readonly makePoint: typeof makePoint;
  /** `ST_AsText(g)`. See `asText`. */
  readonly asText: typeof asText;
  /** A geometry from its WKT or EWKT text. */
  readonly ewkt: typeof ewkt;
}

/**
 * The `postgis` extension, with its column types and functions as members.
 * Declare it (or `Postgis.extension.with(...)`) in the database.
 */
export const extension: Extension.Extension<"postgis", never, Members> = Extension.make("postgis", {
  members: (extension): Members => ({
    geometry: geometryOf(extension),
    point: pointOf(extension),
    dwithin,
    distance,
    makePoint,
    asText,
    ewkt,
  }),
});

/** `Postgis.extension.geometry`. */
export const geometry: GeometryColumn = extension.geometry;
/** `Postgis.extension.point`. */
export const point: PointColumn = extension.point;
