/**
 * PostGIS: the extension, its column types and its functions. Declare
 * `Postgis.extension` in the database, and use the columns and functions
 * from this module. Each column requires the `postgis` extension, so a
 * table that uses one only type checks in a database that declares it:
 *
 *     const places = Table.make("places", {
 *       id: Column.integer().autoIncrement(),
 *       name: Column.text(),
 *       at: Postgis.point(4326),
 *     })
 *     const app = Database.make("app", Postgis.extension, places)
 *
 *     db.select({ name: places.name })
 *       .from(places)
 *       .where(Postgis.dwithin(places.at, Postgis.makePoint(151.2, -33.9, 4326), 0.1))
 *
 * To install it elsewhere, declare `Postgis.extension.with({ schema: "extensions" })`
 * instead; the columns still depend on it, by name.
 *
 * Leaving `postgis` out of the database is a type error that names the
 * table and the extension.
 */
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  type OrNullable,
  type NullableIf,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import * as Predicate from "effect/Predicate";

/**
 * The `postgis` extension. Declare it (or `Postgis.extension.with(...)`) in
 * the database of any table with a PostGIS column.
 */
export const extension: Extension.Extension<"postgis"> = Extension.make("postgis");

/**
 * Any geometry, as Postgres prints it: hex EWKB. Write one as WKT or EWKT
 * (`Postgis.ewkt("SRID=4326;LINESTRING(0 0, 1 1)")`).
 */
export type Geometry = string & Brand.Brand<"effect-orm/Geometry">;
export const Geometry: Schema.Codec<Geometry, string> = Schema.String.pipe(
  Schema.brand("effect-orm/Geometry"),
);

/** A geometry from its WKT or EWKT text, to write or compare with. */
export const ewkt = (text: string): Geometry =>
  // SAFETY: a geometry is its (E)WKT text, branded; the database parses it.
  text as Geometry;

/** A point, decoded from a `geometry(Point)` column. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

const hexByte = (hex: string, index: number) =>
  Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);

/** Decode a hex (E)WKB point. */
const parsePoint = (hex: string): Option.Option<Point> => {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 42) return Option.none();
  const bytes = Uint8Array.from({ length: hex.length / 2 }, (_, index) => hexByte(hex, index));
  const view = new DataView(bytes.buffer);
  const little = bytes[0] === 1;
  const type = view.getUint32(1, little);
  if ((type & 0xffff) !== 1) return Option.none();
  const offset = type & 0x20000000 ? 9 : 5;
  if (bytes.length < offset + 16) return Option.none();
  return Option.some({
    x: view.getFloat64(offset, little),
    y: view.getFloat64(offset + 8, little),
  });
};

const pointCodec = (srid: number): Schema.Codec<Point, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
      SchemaTransformation.transformEffect<Point, string>({
        decode: (hex) =>
          Effect.mapError(
            Effect.fromOption(parsePoint(hex)),
            () => new SchemaIssue.InvalidValue({ message: "Expected a point" }, hex),
          ),
        encode: (part) => Effect.succeed(`SRID=${srid};POINT(${part.x} ${part.y})`),
      }),
    ),
  );

/** A `geometry` column, of any geometry or of one `subtype`, optionally with an SRID. */
export const geometry = (
  subtype?: string,
  srid?: number,
): ColumnBuilder<Dialect.With<Requirement.With<typeof Geometry, "postgis">, "postgres">> =>
  extension.type(
    subtype === undefined
      ? "geometry"
      : `geometry(${subtype}${srid === undefined ? "" : `, ${srid}`})`,
    Geometry,
    // Drivers that read binary (@effect/sql-pg) can't decode geometry; its text is hex EWKB.
    { readAs: "text" },
  );

/** A `geometry(Point, srid)` column (SRID 4326 by default), decoded as `{ x, y }`. */
export const point = (
  srid = 4326,
): ColumnBuilder<
  Dialect.With<Requirement.With<Schema.Codec<Point, string>, "postgis">, "postgres">
> => extension.type(`geometry(Point, ${srid})`, pointCodec(srid), { readAs: "text" });

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/**
 * A geometry argument: an expression, or a value sent as a parameter. A
 * point or WKT value takes the SRID of the expression it is compared with.
 */
export type Operand<L extends string> = Expr<OrNullable<Geometry | Point>, L> | Geometry | Point;

type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
type NullIf<Inputs, T> = NullableIf<Inputs, T>;

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: Array<string | Node> = [`${name}(`];
  args.forEach((arg, index) => parts.push(...(index ? [", ", arg] : [arg])));
  return raw(...parts, ")");
};

/** A value operand, as `geometry`. Without an SRID of its own, it takes `srid`'s. */
const valueNode = (value: Geometry | Point, srid?: Node): Node => {
  const text = Predicate.isString(value) ? value : `POINT(${value.x} ${value.y})`;
  const node = raw(param(text, Schema.String), "::geometry");
  return srid === undefined || /^SRID=/i.test(text) || !/^[A-Za-z]/.test(text)
    ? node
    : call("ST_SetSRID", [node, call("ST_SRID", [srid])]);
};

const operandNode = (value: Operand<string>): Node =>
  isExpr(value) ? value.node : valueNode(value);

/** Two operands. A value without an SRID takes the SRID of the expression beside it. */
const pairNodes = (left: Operand<string>, right: Operand<string>): [Node, Node] => [
  isExpr(left) ? left.node : valueNode(left, isExpr(right) ? right.node : undefined),
  isExpr(right) ? right.node : valueNode(right, isExpr(left) ? left.node : undefined),
];

/**
 * `ST_DWithin(a, b, distance)`: whether `firstValue` and `secondValue` are within `distance` of
 * each other, in the units of their SRID. It can use a GiST index.
 */
export const dwithin = <A extends Operand<string>, B extends Operand<string>>(
  firstValue: A,
  secondValue: B,
  distance: number,
): Expr<NullIf<TypeOf<A> | TypeOf<B>, boolean>, TablesOf<A> | TablesOf<B> | PostgresOnly> =>
  make(
    call("ST_DWithin", [...pairNodes(firstValue, secondValue), param(distance, Schema.Finite)]),
    resultOf(SqlBoolean, firstValue, secondValue),
  );

/** `ST_Distance(a, b)`, in the units of their SRID. */
export const distance = <A extends Operand<string>, B extends Operand<string>>(
  firstValue: A,
  secondValue: B,
): Expr<NullIf<TypeOf<A> | TypeOf<B>, number>, TablesOf<A> | TablesOf<B> | PostgresOnly> =>
  make(
    call("ST_Distance", pairNodes(firstValue, secondValue)),
    resultOf(SqlNumber, firstValue, secondValue),
  );

/** `ST_SetSRID(ST_MakePoint(x, y), srid)`: a point, as a value to compare with. */
export const makePoint = (
  xValue: number,
  yValue: number,
  srid = 4326,
): Expr<Point, PostgresOnly> => {
  const node = call("ST_SetSRID", [
    call("ST_MakePoint", [param(xValue, Schema.Finite), param(yValue, Schema.Finite)]),
    param(srid, Schema.Int),
  ]);
  // Selected as text (hex EWKB), which every driver can read.
  return { ...make<Point>(node, pointCodec(srid)), selectNode: raw("CAST(", node, " AS text)") };
};

/** `ST_AsText(g)`: the geometry as WKT. */
export const asText = <A extends Operand<string>>(
  value: A,
): Expr<NullIf<TypeOf<A>, string>, TablesOf<A> | PostgresOnly> =>
  make(call("ST_AsText", [operandNode(value)]), resultOf(Schema.String, value));
