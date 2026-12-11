/**
 * sqlite-vec: vector search in SQLite. A loadable extension; install the
 * `sqlite-vec` npm package (which ships the library for your platform) and
 * `SqliteVec.extension` finds it, or point it at the library with
 * `SqliteVec.extension.with("/path/to/vec0")`.
 *
 *     const vec = SqliteVec.extension
 *     const docs = vec.table("docs", {
 *       id: Column.integer().primaryKey(),
 *       embedding: vec.float32(384),
 *       lang: Column.text(),
 *       body: Column.text(),
 *     }, { distanceMetric: { embedding: "cosine" }, auxiliary: ["body"] })
 *     const app = Database.make("app", vec, docs)
 *
 *     // Sqlite.layer({ filename, extensions: [app] }) loads it into the connection.
 *     db.select({ id: docs.id, distance: vec.distance(docs) })
 *       .from(docs)
 *       .where(and(vec.knn(docs.embedding, query, 10), eq(docs.lang, "en")))
 *       .orderBy(vec.distance(docs))
 *
 * Vectors decode to `ReadonlyArray<number>` (`bit` vectors to their bytes)
 * and are sent as sqlite-vec's binary form. Vector columns also work in
 * ordinary tables (stored as BLOBs), with the distance functions.
 */
import { createRequire } from "node:module";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { type Requirement, Table } from "@thomasfosterau/effect-orm";
import {
  type AnyCodec,
  type AnyColumnBuilder,
  ColumnBuilder,
  custom,
} from "@thomasfosterau/effect-orm/Column";
import {
  type AnyExpr,
  bindTo,
  type Expr,
  isExpr,
  make,
  type Node,
  NumberFromBigInt,
  param,
  type Predicate,
  raw,
  SqlBoolean,
  SqlInt,
  SqlNumber,
} from "@thomasfosterau/effect-orm/Expr";
import { integer } from "./Column.ts";
import * as Extension from "./Extension.ts";
import { call, type TablesOf } from "./internal/fn.ts";
import * as VirtualTable from "./VirtualTable.ts";

/** vec0 doesn't parse quoted names, so column names must be plain identifiers. */
const quote = (name: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`vec0: column name ${JSON.stringify(name)} must be a plain identifier`);
  }
  return name;
};

// ---------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------

/** A vector, as sqlite-vec stores it: a BLOB. */
const bytes = (u: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(u.byteLength);
  copy.set(u);
  return copy.buffer;
};

/** A float32 vector, as its binary form (a BLOB) or JSON text. */
export const Float32: Schema.Codec<ReadonlyArray<number>, Uint8Array> = Schema.Uint8Array.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Number),
    SchemaTransformation.transform<ReadonlyArray<number>, Uint8Array>({
      decode: (u) => Array.from(new Float32Array(bytes(u))),
      encode: (v) => new Uint8Array(Float32Array.from(v).buffer),
    }),
  ),
) as never;

/** An int8 vector: each element an integer from -128 to 127. */
export const Int8: Schema.Codec<ReadonlyArray<number>, Uint8Array> = Schema.Uint8Array.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Int),
    SchemaTransformation.transform<ReadonlyArray<number>, Uint8Array>({
      decode: (u) => Array.from(new Int8Array(bytes(u))),
      encode: (v) => new Uint8Array(Int8Array.from(v).buffer),
    }),
  ),
) as never;

/** A bit vector: its bytes, 8 dimensions to a byte. */
export const Bit: Schema.Codec<Uint8Array, Uint8Array> = Schema.Uint8Array as never;

/** The `vec0` column type of each vector codec made by this module. */
const vecTypes = new WeakMap<AnyCodec, string>();

type VecColumn<S extends AnyCodec> = ColumnBuilder<Requirement.With<S, "vec">>;

const vector =
  <S extends AnyCodec>(
    extension: Extension.AnyExtension,
    element: "float" | "int8" | "bit",
    base: S,
  ) =>
  (dimensions: number): VecColumn<S> => {
    // A codec per column type, so `vec0` knows its dimensions.
    const codec = base.annotate({}) as unknown as S;
    vecTypes.set(codec, `${element}[${dimensions}]`);
    return custom("BLOB", codec, { dependsOn: [extension] }) as never;
  };

/** A vector argument: an expression, or a float32 vector sent as a parameter. */
export type Operand<L extends string = string> =
  | Expr<ReadonlyArray<number> | Uint8Array | null, L>
  | ReadonlyArray<number>;

const operand = (v: Operand): Node =>
  isExpr(v) ? v.node : param(v, Float32 as unknown as AnyCodec);

// ---------------------------------------------------------------------------
// vec0 tables
// ---------------------------------------------------------------------------

export type DistanceMetric = "l2" | "l1" | "cosine";

export interface TableOptions<K extends string> {
  /** The distance each vector column's KNN queries use (`l2` by default), by key. */
  readonly distanceMetric?: { readonly [_ in K]?: DistanceMetric } | undefined;
  /** Partition key columns (at most 4), by key: KNN queries filtered on them read less. */
  readonly partitionKeys?: ReadonlyArray<K> | undefined;
  /** Auxiliary columns (`+name`), by key: stored, but not filterable in a KNN query. */
  readonly auxiliary?: ReadonlyArray<K> | undefined;
  /** `chunk_size`: vectors per chunk, a multiple of 8. */
  readonly chunkSize?: number | undefined;
}

/** An integer, bound as a bigint and read as a number. */
const BoundInt: AnyCodec = Schema.Union([NumberFromBigInt, Schema.Number]);

/** The SQL type of a metadata, partition key or auxiliary column. */
const scalarType = (c: AnyColumnBuilder, key: string): string => {
  const t = c.config.sqlType.toUpperCase();
  if (t === "INTEGER") return "integer";
  if (t === "REAL") return "float";
  if (t === "TEXT") return "text";
  throw new Error(`vec0: column ${key} must be INTEGER, REAL or TEXT, or a vector`);
};

type Columns<B> = (true extends {
  [K in keyof B]: B[K] extends ColumnBuilder<any, any, any, true, any, any> ? true : false;
}[keyof B]
  ? unknown
  : { readonly rowid: ReturnType<typeof rowid> }) &
  B;

const rowid = () => integer().autoIncrement();

type TableFn = <const Name extends string, const B extends Record<string, AnyColumnBuilder>>(
  name: Name,
  columns: B,
  options?: TableOptions<Extract<keyof B, string>>,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, Columns<B>>, "vec">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name, columns, options = {}) => {
    const names = VirtualTable.columnNames(columns);
    const partition = new Set<string>(options.partitionKeys ?? []);
    const auxiliary = new Set<string>(options.auxiliary ?? []);
    const metric = (options.distanceMetric ?? {}) as Record<string, DistanceMetric | undefined>;
    const keys = Object.keys(columns);
    const pk = keys.find((k) => columns[k]!.config.primaryKey && k !== "rowid");
    const args = keys.map((k) => {
      const c = columns[k]!;
      const n = quote(names[k]!);
      const vec = vecTypes.get(c.schema);
      if (vec !== undefined) {
        const m = metric[k];
        return `${n} ${vec}${m !== undefined ? ` distance_metric=${m}` : ""}`;
      }
      if (k === pk) return `${n} ${scalarType(c, k)} primary key`;
      if (partition.has(k)) return `${n} ${scalarType(c, k)} partition key`;
      if (auxiliary.has(k)) return `+${n} ${scalarType(c, k)}`;
      return `${n} ${scalarType(c, k)}`;
    });
    if (options.chunkSize !== undefined) args.push(`chunk_size=${options.chunkSize}`);
    // vec0 only takes integers bound as integers, and node:sqlite binds a
    // number as a float: bind integer columns as bigints.
    const all = pk === undefined ? { rowid: rowid(), ...columns } : columns;
    const bound = Object.fromEntries(
      Object.entries(all).map(([k, c]) => [
        k,
        c.config.sqlType.toUpperCase() === "INTEGER" ? new ColumnBuilder(BoundInt, c.config) : c,
      ]),
    );
    return VirtualTable.make(name, {
      extension,
      module: "vec0",
      columns: bound,
      args,
      copyColumns: Object.values(names),
      rowid: pk === undefined,
    }) as never;
  };

/** The table a column belongs to, by name (an alias's name for an aliased column). */
const tableName = (column: AnyExpr): string => {
  if (column.node._tag !== "Column") throw new Error("sqlite-vec: expected a vector column");
  return column.node.table;
};

/**
 * `column MATCH query AND k = k`: the `k` rows of a `vec0` table nearest to
 * `query`. Combine it with filters on metadata and partition key columns;
 * order by `distance(table)`.
 */
export const knn = <L extends string>(
  column: Expr<ReadonlyArray<number> | Uint8Array | null, L>,
  query: Operand,
  k: number,
): Predicate<L> =>
  make(
    raw(
      "(",
      column.node,
      " MATCH ",
      isExpr(query) ? query.node : bindTo(column, query),
      " AND ",
      { _tag: "Column", table: tableName(column), name: "k" },
      " = ",
      param(BigInt(k), Schema.BigInt),
      ")",
    ),
    SqlBoolean,
  );

/** The `distance` column of a `vec0` table: how far a row is from a `knn` query. */
export const distance = <T extends Table.AnyTable>(table: T): Expr<number, Table.Name<T>> =>
  make({ _tag: "Column", table: Table.meta(table).name, name: "distance" }, SqlNumber);

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

type Distance = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
) => Expr<number | null, TablesOf<A> | TablesOf<B>>;

const distanceFn =
  (name: string): Distance =>
  (a, b) =>
    make(call(name, [operand(a), operand(b)]), Schema.NullOr(SqlNumber));

/** `vec_distance_l2(a, b)`: Euclidean distance. */
export const distanceL2: Distance = distanceFn("vec_distance_l2");
/** `vec_distance_l1(a, b)`: Manhattan distance. */
export const distanceL1: Distance = distanceFn("vec_distance_l1");
/** `vec_distance_cosine(a, b)`: 1 minus the cosine similarity. */
export const distanceCosine: Distance = distanceFn("vec_distance_cosine");
/** `vec_distance_hamming(a, b)`: differing bits, of two bit vectors. */
export const distanceHamming = <
  A extends Expr<Uint8Array | null, string> | Uint8Array,
  B extends Expr<Uint8Array | null, string> | Uint8Array,
>(
  a: A,
  b: B,
): Expr<number | null, TablesOf<A> | TablesOf<B>> =>
  make(call("vec_distance_hamming", [a, b]), Schema.NullOr(SqlNumber));

/** `vec_length(v)`: the number of dimensions. */
export const length = <V extends Operand>(v: V): Expr<number | null, TablesOf<V>> =>
  make(call("vec_length", [operand(v)]), Schema.NullOr(SqlInt));

/** `vec_type(v)`: `"float32"`, `"int8"` or `"bit"`. */
export const type = <V extends Operand>(
  v: V,
): Expr<"float32" | "int8" | "bit" | null, TablesOf<V>> =>
  make(call("vec_type", [operand(v)]), Schema.NullOr(Schema.Literals(["float32", "int8", "bit"])));

const float32Result = <L extends string>(node: Node): Expr<ReadonlyArray<number> | null, L> =>
  make(node, Schema.NullOr(Float32));

/** `vec_normalize(v)`: the float32 vector scaled to length 1. */
export const normalize = <V extends Operand>(
  v: V,
): Expr<ReadonlyArray<number> | null, TablesOf<V>> =>
  float32Result(call("vec_normalize", [operand(v)]));

/** `vec_slice(v, start, end)`: dimensions `start` (inclusive) to `end` (exclusive). */
export const slice = <V extends Operand>(
  v: V,
  start: number,
  end: number,
): Expr<ReadonlyArray<number> | null, TablesOf<V>> =>
  float32Result(call("vec_slice", [operand(v), start, end]));

/** `vec_add(a, b)`: the element-wise sum of two float32 vectors. */
export const add = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
): Expr<ReadonlyArray<number> | null, TablesOf<A> | TablesOf<B>> =>
  float32Result(call("vec_add", [operand(a), operand(b)]));

/** `vec_sub(a, b)`: the element-wise difference of two float32 vectors. */
export const sub = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
): Expr<ReadonlyArray<number> | null, TablesOf<A> | TablesOf<B>> =>
  float32Result(call("vec_sub", [operand(a), operand(b)]));

/** `vec_to_json(v)`: the vector as JSON text. */
export const toJson = <V extends Operand>(v: V): Expr<string | null, TablesOf<V>> =>
  make(call("vec_to_json", [operand(v)]), Schema.NullOr(Schema.String));

/** `vec_f32(json)`: a float32 vector from JSON text such as `'[1, 2, 3]'`. */
export const f32 = <J extends Expr<string | null, string> | string>(
  json: J,
): Expr<ReadonlyArray<number> | null, TablesOf<J>> => float32Result(call("vec_f32", [json]));

/** `vec_quantize_binary(v)`: one bit per dimension (set when positive). */
export const quantizeBinary = <V extends Operand>(v: V): Expr<Uint8Array | null, TablesOf<V>> =>
  make(call("vec_quantize_binary", [operand(v)]), Schema.NullOr(Bit));

/** `vec_quantize_int8(v, 'unit')`: an int8 vector, from a float32 vector of elements in [-1, 1]. */
export const quantizeInt8 = <V extends Operand>(
  v: V,
): Expr<ReadonlyArray<number> | null, TablesOf<V>> =>
  make(raw("vec_quantize_int8(", operand(v), ", 'unit')"), Schema.NullOr(Int8));

/** `vec_version()`. */
export const version = (): Expr<string> => make(call("vec_version", []), Schema.String);

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** A column of float32 vectors of `dimensions` dimensions (`float[N]` in `vec0`). */
export type VectorColumn = (dimensions: number) => VecColumn<typeof Float32>;
/** A column of int8 vectors (`int8[N]`). */
export type Int8Column = (dimensions: number) => VecColumn<typeof Int8>;
/** A column of bit vectors of `dimensions` bits (`bit[N]`). */
export type BitColumn = (dimensions: number) => VecColumn<typeof Bit>;

/** What `SqliteVec.extension` brings: its columns, tables and functions. */
export interface Members {
  readonly float32: VectorColumn;
  readonly int8: Int8Column;
  readonly bit: BitColumn;
  /** A `vec0` virtual table. See `TableOptions`. */
  readonly table: TableFn;
  readonly knn: typeof knn;
  readonly distance: typeof distance;
  readonly distanceL2: Distance;
  readonly distanceL1: Distance;
  readonly distanceCosine: Distance;
  readonly distanceHamming: typeof distanceHamming;
  readonly length: typeof length;
  readonly type: typeof type;
  readonly normalize: typeof normalize;
  readonly slice: typeof slice;
  readonly add: typeof add;
  readonly sub: typeof sub;
  readonly toJson: typeof toJson;
  readonly f32: typeof f32;
  readonly quantizeBinary: typeof quantizeBinary;
  readonly quantizeInt8: typeof quantizeInt8;
  readonly version: typeof version;
}

/** The library of the `sqlite-vec` npm package, for this platform. */
export const loadablePath = (): string => {
  const require = createRequire(import.meta.url);
  let pkg: { readonly getLoadablePath: () => string };
  try {
    pkg = require("sqlite-vec");
  } catch {
    throw new Error(
      `SqliteVec.extension: install the "sqlite-vec" package, or give the library's path with SqliteVec.extension.with(path)`,
    );
  }
  return pkg.getLoadablePath();
};

/**
 * sqlite-vec, loaded from the `sqlite-vec` npm package. Its types (vector
 * columns), `vec0` tables and functions are members.
 */
export const extension: Extension.Extension<"vec", never, Members> = Extension.make("vec", {
  load: loadablePath,
  members: (extension): Members => ({
    float32: vector(extension, "float", Float32),
    int8: vector(extension, "int8", Int8),
    bit: vector(extension, "bit", Bit),
    table: tableOf(extension),
    knn,
    distance,
    distanceL2,
    distanceL1,
    distanceCosine,
    distanceHamming,
    length,
    type,
    normalize,
    slice,
    add,
    sub,
    toJson,
    f32,
    quantizeBinary,
    quantizeInt8,
    version,
  }),
});

/** `SqliteVec.extension.float32`. */
export const float32: VectorColumn = extension.float32;
/** `SqliteVec.extension.table`. */
export const table: TableFn = extension.table;
