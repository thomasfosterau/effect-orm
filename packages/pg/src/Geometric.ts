/**
 * Postgres's built-in geometric types, as plain objects: `point`, `line`,
 * `lseg`, `box`, `path`, `polygon` and `circle`. (For GIS, see `Postgis`.)
 *
 *     Column.point() // { x: 1, y: 2 }
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { Float } from "@thomasfosterau/effect-orm/internal/float";

export interface Point {
  readonly x: number;
  readonly y: number;
}
/** The infinite line `a·x + b·y + c = 0`. */
export interface Line {
  readonly a: number;
  readonly b: number;
  readonly c: number;
}
/** A line segment between two points. */
export interface Lseg {
  readonly start: Point;
  readonly end: Point;
}
/** A box, by two opposite corners (Postgres stores the upper right first). */
export interface Box {
  readonly high: Point;
  readonly low: Point;
}
/** A path: open (a polyline) or closed (a loop). */
export interface Path {
  readonly points: ReadonlyArray<Point>;
  readonly closed: boolean;
}
/** A closed polygon. */
export interface Polygon {
  readonly points: ReadonlyArray<Point>;
}
export interface Circle {
  readonly center: Point;
  readonly radius: number;
}

const numbers = (text: string): globalThis.Array<number> =>
  (text.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Infinity|NaN/g) ?? []).map(Number);

const points = (ns: ReadonlyArray<number>): globalThis.Array<Point> =>
  Array.chunksOf(ns, 2).flatMap(([x, y]) => (y === undefined ? [] : [{ x, y }]));

const pt = (p: Point) => `(${p.x},${p.y})`;

const PointStruct = Schema.Struct({ x: Float, y: Float });

const textCodec = <T>(
  name: string,
  type: Schema.Codec<T, T, never, never>,
  parse: (text: string) => Option.Option<T>,
  format: (value: T) => string,
): Schema.Codec<T, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      type,
      SchemaTransformation.transformEffect({
        decode: (text: string) =>
          Effect.mapError(
            Effect.fromOption(parse(text)),
            () => new SchemaIssue.InvalidValue({ message: `Expected a ${name}` }, text),
          ),
        encode: (v: T) => Effect.succeed(format(v)),
      }),
    ),
  );

/** @internal */
export const PointFromText = textCodec<Point>(
  "point",
  PointStruct,
  (t) => Array.head(points(numbers(t))),
  pt,
);

/** @internal */
export const LineFromText = textCodec<Line>(
  "line",
  Schema.Struct({ a: Float, b: Float, c: Float }),
  (t) => {
    const [a, b, c] = numbers(t);
    return a === undefined || b === undefined || c === undefined
      ? Option.none()
      : Option.some({ a, b, c });
  },
  (l) => `{${l.a},${l.b},${l.c}}`,
);

/** @internal */
export const LsegFromText = textCodec<Lseg>(
  "lseg",
  Schema.Struct({ start: PointStruct, end: PointStruct }),
  (t) => {
    const [start, end] = points(numbers(t));
    return start && end ? Option.some({ start, end }) : Option.none();
  },
  (l) => `[${pt(l.start)},${pt(l.end)}]`,
);

/** @internal */
export const BoxFromText = textCodec<Box>(
  "box",
  Schema.Struct({ high: PointStruct, low: PointStruct }),
  (t) => {
    const [high, low] = points(numbers(t));
    return high && low ? Option.some({ high, low }) : Option.none();
  },
  (b) => `${pt(b.high)},${pt(b.low)}`,
);

/** @internal */
export const PathFromText = textCodec<Path>(
  "path",
  Schema.Struct({ points: Schema.Array(PointStruct), closed: Schema.Boolean }),
  (t) => Option.some({ points: points(numbers(t)), closed: t.trim().startsWith("(") }),
  (p) => {
    const inner = p.points.map(pt).join(",");
    return p.closed ? `(${inner})` : `[${inner}]`;
  },
);

/** @internal */
export const PolygonFromText = textCodec<Polygon>(
  "polygon",
  Schema.Struct({ points: Schema.Array(PointStruct) }),
  (t) => Option.some({ points: points(numbers(t)) }),
  (p) => `(${p.points.map(pt).join(",")})`,
);

/** @internal */
export const CircleFromText = textCodec<Circle>(
  "circle",
  Schema.Struct({ center: PointStruct, radius: Float }),
  (t) => {
    const [x, y, radius] = numbers(t);
    return x === undefined || y === undefined || radius === undefined
      ? Option.none()
      : Option.some({ center: { x, y }, radius });
  },
  (c) => `<${pt(c.center)},${c.radius}>`,
);
