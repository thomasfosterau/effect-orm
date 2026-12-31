/**
 * sqlite-vec: vector search in SQLite. A loadable extension; install the
 * `sqlite-vec` npm package (which ships the library for your platform) and
 * `SqliteVec.extension` finds it, or point it at the library with
 * `SqliteVec.extension.with("/path/to/vec0")`.
 *
 *     const docs = SqliteVec.table("docs", {
 *       id: Column.integer().primaryKey(),
 *       embedding: Column.vector(384),   // or SqliteVec.float32(384)
 *       lang: Column.text(),
 *       body: Column.text(),
 *     }, { distanceMetric: { embedding: "cosine" }, auxiliary: ["body"] })
 *     const app = Database.make("app", SqliteVec.extension, docs)
 *
 *     // Sqlite.layer({ filename, extensions: [app] }) loads it into the connection.
 *     db.select({ id: docs.id, distance: SqliteVec.distance(docs) })
 *       .from(docs)
 *       .where(and(SqliteVec.knn(docs.embedding, query, 10), eq(docs.lang, "en")))
 *       .orderBy(SqliteVec.distance(docs))
 *
 * Vectors decode to `ReadonlyArray<number>` (`bit` vectors to their bytes)
 * and are sent as sqlite-vec's binary form. Vector columns also work in
 * ordinary tables (stored as BLOBs), with the distance functions.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Option from "effect/Option";
import * as HashSet from "effect/HashSet";
import { hasProperty, isFunction } from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Dialect from "@thomasfosterau/effect-orm/Dialect";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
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
  type OrNullable,
  nullable,
} from "@thomasfosterau/effect-orm/Expr";
import { integer } from "./internal/custom.ts";
import * as Extension from "./Extension.ts";
import { call, type TablesOf } from "./internal/fn.ts";
import * as VirtualTable from "./VirtualTable.ts";
import * as Record from "effect/Record";
import { Float } from "@thomasfosterau/effect-orm/internal/float";

/** vec0 doesn't parse quoted names, so column names must be plain identifiers. */
const quote = (name: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new DeclarationError({
      message: `vec0: column name ${jsonText(name)} must be a plain identifier`,
    });
  }
  return name;
};

// ---------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------

/** A vector, as sqlite-vec stores it: a BLOB. */
const bytes = (units: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(units.byteLength);
  copy.set(units);
  return copy.buffer;
};

/** A float32 vector, as its binary form (a BLOB) or JSON text. */
// SAFETY: the transformation decodes the float32 BLOB to its elements, and encodes them back.
export const Float32: Schema.Codec<ReadonlyArray<number>, Uint8Array> = Schema.Uint8Array.pipe(
  Schema.decodeTo(
    Schema.Array(Float),
    SchemaTransformation.transform<ReadonlyArray<number>, Uint8Array>({
      decode: (units) => Array.from(new Float32Array(bytes(units))),
      encode: (value) => new Uint8Array(Float32Array.from(value).buffer),
    }),
  ),
) as never;

/** An int8 vector: each element an integer from -128 to 127. */
// SAFETY: the transformation decodes the int8 BLOB to its elements, and encodes them back.
export const Int8: Schema.Codec<ReadonlyArray<number>, Uint8Array> = Schema.Uint8Array.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.Int),
    SchemaTransformation.transform<ReadonlyArray<number>, Uint8Array>({
      decode: (units) => Array.from(new Int8Array(bytes(units))),
      encode: (value) => new Uint8Array(Int8Array.from(value).buffer),
    }),
  ),
) as never;

/** A bit vector: its bytes, 8 dimensions to a byte. */
export const Bit: Schema.Codec<Uint8Array, Uint8Array> = Schema.Uint8Array;
/** The type `Bit` decodes to. */
export type Bit = typeof Bit.Type;

/** The `vec0` column type of each vector codec made by this module. */
const vecTypes = new WeakMap<AnyCodec, string>();

type VecColumn<S extends AnyCodec> = ColumnBuilder<
  Dialect.With<Requirement.With<S, "vec">, "sqlite">
>;

const vector =
  <S extends AnyCodec>(
    extension: Extension.AnyExtension,
    element: "float" | "int8" | "bit",
    base: S,
  ) =>
  (dimensions: number): VecColumn<S> => {
    // A codec per column type, so `vec0` knows its dimensions.
    // SAFETY: `annotate` keeps the codec's type.
    const codec = base.annotate({}) as S;
    vecTypes.set(codec, `${element}[${dimensions}]`);
    // SAFETY: the column stores the vector as a BLOB and depends on the extension, as
    // `VecColumn<S>` states.
    return custom("BLOB", codec, { dependsOn: [extension] }) as never;
  };

/** A vector argument: an expression, or a float32 vector sent as a parameter. */
export type Operand<L extends string = string> =
  | Expr<OrNullable<ReadonlyArray<number> | Uint8Array>, L>
  | ReadonlyArray<number>;

const operand = (value: Operand): Node => (isExpr(value) ? value.node : param(value, Float32));

// ---------------------------------------------------------------------------
// vec0 tables
// ---------------------------------------------------------------------------

export type DistanceMetric = "l2" | "l1" | "cosine";

export interface TableOptions<K extends string> {
  /** The distance each vector column's KNN queries use (`l2` by default), by key. */
  readonly distanceMetric?: { readonly [_ in K]?: DistanceMetric };
  /** Partition key columns (at most 4), by key: KNN queries filtered on them read less. */
  readonly partitionKeys?: ReadonlyArray<K>;
  /** Auxiliary columns (`+name`), by key: stored, but not filterable in a KNN query. */
  readonly auxiliary?: ReadonlyArray<K>;
  /** `chunk_size`: vectors per chunk, a multiple of 8. */
  readonly chunkSize?: number;
}

/** An integer, bound as a bigint and read as a number. */
const BoundInt: AnyCodec = Schema.Union([NumberFromBigInt, Schema.Int]);

/** The SQL type of a metadata, partition key or auxiliary column. */
const scalarType = (anyColumnBuilder: AnyColumnBuilder, key: string): string => {
  const upperCase = anyColumnBuilder.config.sqlType.toUpperCase();
  if (upperCase === "INTEGER") return "integer";
  if (upperCase === "REAL") return "float";
  if (upperCase === "TEXT") return "text";
  throw new DeclarationError({
    message: `vec0: column ${key} must be INTEGER, REAL or TEXT, or a vector`,
  });
};

type Columns<B> = (true extends {
  [K in keyof B]: B[K] extends ColumnBuilder<any, any, any, true, any, any> ? true : false;
}[keyof B]
  ? unknown
  : { readonly rowid: ReturnType<typeof rowid> }) &
  B;

const rowid = () => integer().autoIncrement();

type TableFn = <
  const Name extends string,
  const B extends globalThis.Record<string, AnyColumnBuilder>,
>(
  name: Name,
  columns: B,
  options?: TableOptions<Extract<keyof B, string>>,
) => VirtualTable.VirtualTable<Name, Table.BindColumns<Name, Columns<B>>, "vec">;

const tableOf =
  (extension: Extension.AnyExtension): TableFn =>
  (name, columns, options = {}) => {
    const nameOf = VirtualTable.columnNameOf(columns);
    const partition = HashSet.fromIterable<string>(options.partitionKeys ?? []);
    const auxiliary = HashSet.fromIterable<string>(options.auxiliary ?? []);
    // SAFETY: `distanceMetric` maps column keys to metrics.
    const metric = (options.distanceMetric ?? {}) as globalThis.Record<string, DistanceMetric>;
    const entries = Record.toEntries(columns);
    const pk = entries.find(
      ([key, anyColumnBuilder]) => anyColumnBuilder.config.primaryKey && key !== "rowid",
    )?.[0];
    const args = entries.map(([key, anyColumnBuilder]) => {
      const quoteText = quote(nameOf(key));
      const vec = vecTypes.get(anyColumnBuilder.schema);
      if (vec !== undefined) {
        const match = Option.match(Record.get(metric, key), {
          onNone: () => "",
          onSome: (distanceMetric) => ` distance_metric=${distanceMetric}`,
        });
        return `${quoteText} ${vec}${match}`;
      }
      if (key === pk) return `${quoteText} ${scalarType(anyColumnBuilder, key)} primary key`;
      if (HashSet.has(partition, key))
        return `${quoteText} ${scalarType(anyColumnBuilder, key)} partition key`;
      if (HashSet.has(auxiliary, key)) return `+${quoteText} ${scalarType(anyColumnBuilder, key)}`;
      return `${quoteText} ${scalarType(anyColumnBuilder, key)}`;
    });
    if (options.chunkSize !== undefined) args.push(`chunk_size=${options.chunkSize}`);
    // vec0 only takes integers bound as integers, and node:sqlite binds a
    // number as a float: bind integer columns as bigints.
    const all = pk === undefined ? { rowid: rowid(), ...columns } : columns;
    const bound = Record.fromEntries(
      Record.toEntries(all).map(([key, anyColumnBuilder]) => [
        key,
        anyColumnBuilder.config.sqlType.toUpperCase() === "INTEGER"
          ? new ColumnBuilder(BoundInt, anyColumnBuilder.config)
          : anyColumnBuilder,
      ]),
    );
    // SAFETY: the table is built from the declared columns, named `name`, as `TableFn` states.
    return VirtualTable.make(name, {
      extension,
      module: "vec0",
      columns: bound,
      args,
      copyColumns: Record.keys(columns).map(nameOf),
      rowid: pk === undefined,
    }) as never;
  };

/** The table a column belongs to, by name (an alias's name for an aliased column). */
const tableName = (column: AnyExpr): string => {
  if (column.node._tag !== "Column")
    throw new DeclarationError({ message: "sqlite-vec: expected a vector column" });
  return column.node.table;
};

/**
 * `column MATCH query AND k = k`: the `position` rows of a `vec0` table nearest to
 * `query`. Combine it with filters on metadata and partition key columns;
 * order by `distance(table)`.
 */
export const knn = <L extends string>(
  column: Expr<OrNullable<ReadonlyArray<number> | Uint8Array>, L>,
  query: Operand,
  position: number,
): Predicate<L | SqliteOnly> =>
  make(
    raw(
      "(",
      column.node,
      " MATCH ",
      isExpr(query) ? query.node : bindTo(column, query),
      " AND ",
      { _tag: "Column", table: tableName(column), name: "k" },
      " = ",
      param(BigInt(position), Schema.BigInt),
      ")",
    ),
    SqlBoolean,
  );

/** The `distance` column of a `vec0` table: how far a row is from a `knn` query. */
export const distance = <T extends Table.AnyTable>(
  table: T,
): Expr<number, Table.Name<T> | SqliteOnly> =>
  make({ _tag: "Column", table: Table.meta(table).name, name: "distance" }, SqlNumber);

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

type Distance = <A extends Operand, B extends Operand>(
  a: A,
  b: B,
) => Expr<Option.Option<number>, TablesOf<A> | TablesOf<B> | SqliteOnly>;

const distanceFn =
  (name: string): Distance =>
  (firstValue, secondValue) =>
    make(call(name, [operand(firstValue), operand(secondValue)]), nullable(SqlNumber));

/** `vec_distance_l2(a, b)`: Euclidean distance. */
export const distanceL2: Distance = distanceFn("vec_distance_l2");
/** `vec_distance_l1(a, b)`: Manhattan distance. */
export const distanceL1: Distance = distanceFn("vec_distance_l1");
/** `vec_distance_cosine(a, b)`: 1 minus the cosine similarity. */
export const distanceCosine: Distance = distanceFn("vec_distance_cosine");
/** `vec_distance_hamming(a, b)`: differing bits, of two bit vectors. */
export const distanceHamming = <
  A extends Expr<OrNullable<Uint8Array>, string> | Uint8Array,
  B extends Expr<OrNullable<Uint8Array>, string> | Uint8Array,
>(
  firstValue: A,
  secondValue: B,
): Expr<Option.Option<number>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
  make(call("vec_distance_hamming", [firstValue, secondValue]), nullable(SqlNumber));

/** `vec_length(v)`: the number of dimensions. */
export const length = <V extends Operand>(
  value: V,
): Expr<Option.Option<number>, TablesOf<V> | SqliteOnly> =>
  make(call("vec_length", [operand(value)]), nullable(SqlInt));

/** `vec_type(v)`: `"float32"`, `"int8"` or `"bit"`. */
export const type = <V extends Operand>(
  value: V,
): Expr<Option.Option<"float32" | "int8" | "bit">, TablesOf<V> | SqliteOnly> =>
  make(call("vec_type", [operand(value)]), nullable(Schema.Literals(["float32", "int8", "bit"])));

const float32Result = <L extends string>(
  node: Node,
): Expr<Option.Option<ReadonlyArray<number>>, L | SqliteOnly> => make(node, nullable(Float32));

/** `vec_normalize(v)`: the float32 vector scaled to length 1. */
export const normalize = <V extends Operand>(
  value: V,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<V> | SqliteOnly> =>
  float32Result(call("vec_normalize", [operand(value)]));

/** `vec_slice(v, start, end)`: dimensions `start` (inclusive) to `end` (exclusive). */
export const slice = <V extends Operand>(
  value: V,
  start: number,
  end: number,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<V> | SqliteOnly> =>
  float32Result(call("vec_slice", [operand(value), start, end]));

/** `vec_add(a, b)`: the element-wise sum of two float32 vectors. */
export const add = <A extends Operand, B extends Operand>(
  firstValue: A,
  secondValue: B,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
  float32Result(call("vec_add", [operand(firstValue), operand(secondValue)]));

/** `vec_sub(a, b)`: the element-wise difference of two float32 vectors. */
export const sub = <A extends Operand, B extends Operand>(
  firstValue: A,
  secondValue: B,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<A> | TablesOf<B> | SqliteOnly> =>
  float32Result(call("vec_sub", [operand(firstValue), operand(secondValue)]));

/** `vec_to_json(v)`: the vector as JSON text. */
export const toJson = <V extends Operand>(
  value: V,
): Expr<Option.Option<string>, TablesOf<V> | SqliteOnly> =>
  make(call("vec_to_json", [operand(value)]), nullable(Schema.String));

/** `vec_f32(json)`: a float32 vector from JSON text such as `'[1, 2, 3]'`. */
export const f32 = <J extends Expr<OrNullable<string>, string> | string>(
  json: J,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<J> | SqliteOnly> =>
  float32Result(call("vec_f32", [json]));

/** `vec_quantize_binary(v)`: one bit per dimension (set when positive). */
export const quantizeBinary = <V extends Operand>(
  value: V,
): Expr<Option.Option<Uint8Array>, TablesOf<V> | SqliteOnly> =>
  make(call("vec_quantize_binary", [operand(value)]), nullable(Bit));

/** `vec_quantize_int8(v, 'unit')`: an int8 vector, from a float32 vector of elements in [-1, 1]. */
export const quantizeInt8 = <V extends Operand>(
  value: V,
): Expr<Option.Option<ReadonlyArray<number>>, TablesOf<V> | SqliteOnly> =>
  make(raw("vec_quantize_int8(", operand(value), ", 'unit')"), nullable(Int8));

/** `vec_version()`. */
export const version = (): Expr<string, SqliteOnly> => make(call("vec_version", []), Schema.String);

// ---------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------

/** A column of float32 vectors of `dimensions` dimensions (`float[N]` in `vec0`). */
export type VectorColumn = (dimensions: number) => VecColumn<typeof Float32>;
/** A column of int8 vectors (`int8[N]`). */
export type Int8Column = (dimensions: number) => VecColumn<typeof Int8>;
/** A column of bit vectors of `dimensions` bits (`bit[N]`). */
export type BitColumn = (dimensions: number) => VecColumn<typeof Bit>;

/** The `sqlite-vec` npm package's entry: just the part this module calls. */
const isSqliteVec = (input: unknown): input is { readonly getLoadablePath: () => string } =>
  hasProperty(input, "getLoadablePath") && isFunction(input.getLoadablePath);

/** The library of the `sqlite-vec` npm package, for this platform. */
export const loadablePath = (): string => {
  const pkg = Result.getOrUndefined(
    Result.try((): unknown =>
      // `process.getBuiltinModule`, not an import of `node:module`, so this
      // module loads where Node's built-ins don't (Workers, D1).
      globalThis.process.getBuiltinModule("node:module").createRequire(import.meta.url)(
        "sqlite-vec",
      ),
    ),
  );
  if (isSqliteVec(pkg)) return pkg.getLoadablePath();
  throw new DeclarationError({
    message: `SqliteVec.extension: install the "sqlite-vec" package, or give the library's path with SqliteVec.extension.with(path)`,
  });
};

/**
 * sqlite-vec, loaded from the `sqlite-vec` npm package (or from
 * `SqliteVec.extension.with(path)`).
 */
export const extension: Extension.Extension<"vec"> = Extension.make("vec", { load: loadablePath });

/** A column of float32 vectors of `dimensions` dimensions (`float[N]` in `vec0`). */
export const float32: VectorColumn = vector(extension, "float", Float32);
/** A column of int8 vectors (`int8[N]`). */
export const int8: Int8Column = vector(extension, "int8", Int8);
/** A column of bit vectors of `dimensions` bits (`bit[N]`). */
export const bit: BitColumn = vector(extension, "bit", Bit);
/** A `vec0` virtual table. See `TableOptions`. */
export const table: TableFn = tableOf(extension);
