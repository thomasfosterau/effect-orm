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
  Array.chunksOf(ns, 2).flatMap(([xValue, yValue]) =>
    yValue === undefined ? [] : [{ x: xValue, y: yValue }],
  );

const pt = (point: Point) => `(${point.x},${point.y})`;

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
        encode: (value: T) => Effect.succeed(format(value)),
      }),
    ),
  );

/** @internal */
export const PointFromText = textCodec<Point>(
  "point",
  PointStruct,
  (text) => Array.head(points(numbers(text))),
  pt,
);

/** @internal */
export const LineFromText = textCodec<Line>(
  "line",
  Schema.Struct({ a: Float, b: Float, c: Float }),
  (text) => {
    const [first, second, third] = numbers(text);
    return first === undefined || second === undefined || third === undefined
      ? Option.none()
      : Option.some({ a: first, b: second, c: third });
  },
  (line) => `{${line.a},${line.b},${line.c}}`,
);

/** @internal */
export const LsegFromText = textCodec<Lseg>(
  "lseg",
  Schema.Struct({ start: PointStruct, end: PointStruct }),
  (text) => {
    const [start, end] = points(numbers(text));
    return start && end ? Option.some({ start, end }) : Option.none();
  },
  (lseg) => `[${pt(lseg.start)},${pt(lseg.end)}]`,
);

/** @internal */
export const BoxFromText = textCodec<Box>(
  "box",
  Schema.Struct({ high: PointStruct, low: PointStruct }),
  (text) => {
    const [high, low] = points(numbers(text));
    return high && low ? Option.some({ high, low }) : Option.none();
  },
  (box) => `${pt(box.high)},${pt(box.low)}`,
);

/** @internal */
export const PathFromText = textCodec<Path>(
  "path",
  Schema.Struct({ points: Schema.Array(PointStruct), closed: Schema.Boolean }),
  (text) => Option.some({ points: points(numbers(text)), closed: text.trim().startsWith("(") }),
  (path) => {
    const inner = path.points.map(pt).join(",");
    return path.closed ? `(${inner})` : `[${inner}]`;
  },
);

/** @internal */
export const PolygonFromText = textCodec<Polygon>(
  "polygon",
  Schema.Struct({ points: Schema.Array(PointStruct) }),
  (text) => Option.some({ points: points(numbers(text)) }),
  (polygon) => `(${polygon.points.map(pt).join(",")})`,
);

/** @internal */
export const CircleFromText = textCodec<Circle>(
  "circle",
  Schema.Struct({ center: PointStruct, radius: Float }),
  (text) => {
    const [xValue, yValue, radius] = numbers(text);
    return xValue === undefined || yValue === undefined || radius === undefined
      ? Option.none()
      : Option.some({ center: { x: xValue, y: yValue }, radius });
  },
  (circle) => `<${pt(circle.center)},${circle.radius}>`,
);
