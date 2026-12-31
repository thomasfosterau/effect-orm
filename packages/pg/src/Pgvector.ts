/**
 * pgvector: the extension, its column types (`vector`, `halfvec`,
 * `sparsevec`, and binary vectors in Postgres's own `bit`), distances,
 * functions, indexes and query settings. Declare `Pgvector.extension` in the
 * database, and use the columns and functions from this module (or
 * `Column.vector` and `Search`):
 *
 *     const items = Table.make("items", {
 *       id: Column.integer().autoIncrement(),
 *       embedding: Pgvector.vector(1536),
 *     })
 *     const itemsEmbedding = Pgvector.hnsw("items_embedding_idx", items, items.embedding, {
 *       distance: "cosine",
 *     })
 *     const app = Database.make("app", Pgvector.extension, items, itemsEmbedding)
 *
 *     db.select().from(items).orderBy(Pgvector.cosineDistance(items.embedding, query)).limit(10)
 *
 * A pgvector column requires the extension, so leaving it out of the
 * database is a type error. So does an index from `hnsw` or `ivfflat`.
 *
 * Search settings (`hnsw.ef_search`, iterative scans, `ivfflat.probes`) are
 * per transaction: `Pgvector.withSearch({ efSearch: 100 }, effect)` runs the
 * effect in a transaction with them set.
 */
import * as Array from "effect/Array";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { Dialect, Requirement, Table } from "@thomasfosterau/effect-orm";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import type { ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import {
  type Aggregate,
  type AnyExpr,
  bindTo,
  type Expr,
  isExpr,
  make,
  type Node,
  param,
  raw,
  SqlInt,
  SqlNumber,
  type OrNullable,
  type NullableIf,
  nullable,
  resultOf,
} from "@thomasfosterau/effect-orm/Expr";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Extension from "./Extension.ts";
import { withLocalSettings } from "./internal/settings.ts";
import * as Record from "effect/Record";
import { definedEntries } from "@thomasfosterau/effect-orm/internal/defined";

export { cosineDistance, l1Distance, l2Distance, negativeInnerProduct } from "./Search.ts";

/**
 * The `vector` extension. Declare it (or `Pgvector.extension.with(...)`) in
 * the database of any table with a pgvector column.
 */
export const extension: Extension.Extension<"vector"> = Extension.make("vector");

// ---------------------------------------------------------------------------
// Column types
// ---------------------------------------------------------------------------

const parseVector = (text: string) => {
  const values = text
    .replace(/^\[|\]$/g, "")
    .split(",")
    .filter((part) => part.trim() !== "")
    .map(Number);
  return text.startsWith("[") && values.every(Number.isFinite)
    ? Effect.succeed(values)
    : Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a vector" }, text));
};

const vectorTransformation = SchemaTransformation.transformEffect<ReadonlyArray<number>, string>({
  decode: parseVector,
  encode: (values) => Effect.succeed(`[${values.join(",")}]`),
});

/** pgvector's text form, `[1,2,3]`, of any length. */
const vectorText: Schema.Codec<ReadonlyArray<number>, string> = Schema.String.pipe(
  Schema.decodeTo(Schema.Array(Schema.Finite), vectorTransformation),
);

/** pgvector's text form, `[1,2,3]`, checked to have `dimensions` elements. */
export const codec = (dimensions: number): Schema.Codec<ReadonlyArray<number>, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(Schema.Finite).check(
        Schema.makeFilter(
          (value) => value.length === dimensions || `Expected a vector of ${dimensions} dimensions`,
          {
            identifier: "VectorDimensions",
            title: `${dimensions} dimensions`,
            description: "a vector with exactly this many dimensions",
          },
        ),
      ),
      vectorTransformation,
    ),
  );

type VectorColumn<T> = ColumnBuilder<
  Dialect.With<Requirement.With<Schema.Codec<T, string>, "vector">, "postgres">
>;

/** A `vector(dimensions)` column (single precision), decoded as an array of numbers. */
export const vector = (dimensions: number): VectorColumn<ReadonlyArray<number>> =>
  extension.type(`vector(${dimensions})`, codec(dimensions), { readAs: "text" });

/**
 * A `halfvec(dimensions)` column: half precision, half the storage, and
 * indexable up to 4,000 dimensions. Decoded as an array of numbers.
 */
export const halfvec = (dimensions: number): VectorColumn<ReadonlyArray<number>> =>
  extension.type(`halfvec(${dimensions})`, codec(dimensions), { readAs: "text" });

/**
 * A sparse vector: its dimensions, and its non-zero elements by 1-based
 * index (as pgvector numbers them): `{ dimensions: 5, values: { 1: 1, 3: 2.5 } }`.
 */
export interface SparseVector {
  readonly dimensions: number;
  readonly values: Readonly<globalThis.Record<number, number>>;
}

const sparseText = /^\{([^}]*)\}\/(\d+)$/;

/** pgvector's sparse text form, `{1:1,3:2.5}/5`. */
export const sparseCodec = (dimensions?: number): Schema.Codec<SparseVector, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      // SAFETY: the struct decodes `SparseVector`, with the dimension check applied.
      Schema.Struct({
        dimensions: Schema.Int,
        values: Schema.Record(Schema.String, Schema.Finite),
      }).check(
        Schema.makeFilter(
          (value) =>
            dimensions === undefined ||
            value.dimensions === dimensions ||
            `Expected a sparse vector of ${dimensions} dimensions`,
          {
            identifier: "SparseVectorDimensions",
            title: `${dimensions ?? "any"} dimensions`,
            description: "a sparse vector with this many dimensions",
          },
        ),
      ) as Schema.Codec<SparseVector>,
      SchemaTransformation.transformEffect<SparseVector, string>({
        decode: (text) => {
          const match = sparseText.exec(text.trim());
          if (!match) {
            return Effect.fail(
              new SchemaIssue.InvalidValue({ message: "Expected a sparse vector" }, text),
            );
          }
          const values: globalThis.Record<number, number> = {};
          Array.forEach(
            Array.getUnsafe(match, 1)
              .split(",")
              .filter((part) => part.trim() !== ""),
            (pair) => {
              const [id, value] = pair.split(":");
              values[Number(id)] = Number(value);
            },
          );
          return Effect.succeed({ dimensions: Number(match[2]), values });
        },
        encode: (sparseVector) =>
          Effect.succeed(
            `{${Record.toEntries(sparseVector.values)
              .map(([id, xValue]) => `${id}:${xValue}`)
              .join(",")}}/${sparseVector.dimensions}`,
          ),
      }),
    ),
  );

/** A `sparsevec(dimensions)` column, decoded as a `SparseVector`. */
export const sparsevec = (dimensions: number): VectorColumn<SparseVector> =>
  extension.type(`sparsevec(${dimensions})`, sparseCodec(dimensions), { readAs: "text" });

// ---------------------------------------------------------------------------
// Distances and functions
// ---------------------------------------------------------------------------

type TablesOf<A> = A extends Expr<any, infer L> ? L : never;
type TypeOf<A> = A extends Expr<infer T, any> ? T : A;
type NullIf<Inputs, T> = NullableIf<Inputs, T>;

/** The pgvector type of an expression: a column's declared type, or `vector`. */
const typeOf = (anyExpr: AnyExpr): string => {
  // SAFETY: a column carries its declared SQL type in `config.sqlType`; reading an absent one is
  // `undefined`.
  const sqlType = (anyExpr as { readonly config?: { readonly sqlType?: string } }).config?.sqlType;
  // SAFETY: a vector expression carries its type in `vectorType`; reading an absent one is
  // `undefined`.
  const known = (anyExpr as { readonly vectorType?: string }).vectorType ?? sqlType ?? "vector";
  return known.replace(/\(.*$/, "");
};

/** A plain value bound against `left`, cast to its pgvector type. */
export const bindVector = (left: AnyExpr, value: unknown): Node =>
  raw(bindTo(left, value), `::${typeOf(left)}`);

const call = (name: string, args: ReadonlyArray<Node>): Node => {
  const parts: globalThis.Array<string | Node> = [`${name}(`];
  args.forEach((arg, index) => parts.push(...(index ? [", ", arg] : [arg])));
  return raw(...parts, ")");
};

/** A vector expression carrying its pgvector type, for the casts of values beside it. */
const vectorExpr = <T, L extends string>(
  node: Node,
  schema: Schema.Codec<any, any>,
  type: string,
) =>
  Object.assign(make<T, L>(node, schema), {
    vectorType: type,
    selectNode: raw("CAST(", node, " AS text)"),
  });

/** A binary vector (`bit(n)`): its bits, as a string of `0` and `1`. */
export type Bits = string;

type BitDistance = <
  T extends OrNullable<Bits>,
  L extends string,
  V extends Expr<OrNullable<Bits>, string> | Bits,
>(
  left: Expr<T, L>,
  right: V,
) => Expr<NullIf<T | TypeOf<V>, number>, L | TablesOf<V> | PostgresOnly>;

const bitDistance =
  (op: string): BitDistance =>
  (left, right) =>
    make(
      raw(
        "(",
        left.node,
        ` ${op} `,
        isExpr(right) ? right.node : raw(param(right, Schema.String), "::bit"),
        ")",
      ),
      resultOf(SqlNumber, left, right),
    );

/** `<~>`: Hamming distance between binary vectors. */
export const hammingDistance: BitDistance = bitDistance("<~>");
/** `<%>`: Jaccard distance between binary vectors. */
export const jaccardDistance: BitDistance = bitDistance("<%>");

/** A vector argument: an expression, or numbers bound as a `vector`. */
export type VectorArg<L extends string> =
  | Expr<OrNullable<ReadonlyArray<number>>, L>
  | ReadonlyArray<number>;

const vectorNode = (vectorArg: VectorArg<string>): Node =>
  isExpr(vectorArg)
    ? vectorArg.node
    : raw(param(`[${vectorArg.join(",")}]`, Schema.String), "::vector");

const vectorTypeOf = (vectorArg: VectorArg<string>): string =>
  isExpr(vectorArg) ? typeOf(vectorArg) : "vector";

/**
 * `binary_quantize(v)`: one bit per element, set where it is positive. Index
 * it (`hnsw` with `bit_hamming_ops`, see `hnswBinary`) to search a binary
 * copy, then re-rank by the full vector.
 */
export const binaryQuantize = <V extends VectorArg<string>>(
  value: V,
): Expr<NullIf<TypeOf<V>, Bits>, TablesOf<V> | PostgresOnly> =>
  Object.assign(
    make<NullIf<TypeOf<V>, Bits>, TablesOf<V> | PostgresOnly>(
      call("binary_quantize", [vectorNode(value)]),
      resultOf(Schema.String, value),
    ),
    { selectNode: raw("CAST(", call("binary_quantize", [vectorNode(value)]), " AS text)") },
  );

/** `l2_normalize(v)`: the vector scaled to length 1. */
export const l2Normalize = <V extends VectorArg<string>>(
  value: V,
): Expr<NullIf<TypeOf<V>, ReadonlyArray<number>>, TablesOf<V> | PostgresOnly> =>
  vectorExpr(
    call("l2_normalize", [vectorNode(value)]),
    resultOf(vectorText, value),
    vectorTypeOf(value),
  );

/** `subvector(v, start, count)`: `count` elements from the 1-based `start`. */
export const subvector = <V extends VectorArg<string>>(
  value: V,
  start: number,
  count: number,
): Expr<NullIf<TypeOf<V>, ReadonlyArray<number>>, TablesOf<V> | PostgresOnly> =>
  vectorExpr(
    call("subvector", [vectorNode(value), param(start, Schema.Int), param(count, Schema.Int)]),
    resultOf(vectorText, value, start, count),
    vectorTypeOf(value),
  );

/** `vector_dims(v)`: the number of dimensions. */
export const dims = <V extends VectorArg<string>>(
  value: V,
): Expr<NullIf<TypeOf<V>, number>, TablesOf<V> | PostgresOnly> =>
  make(call("vector_dims", [vectorNode(value)]), resultOf(SqlInt, value));

/** `l2_norm(v)` (`vector_norm` for `vector`): the Euclidean length. */
export const norm = <V extends VectorArg<string>>(
  value: V,
): Expr<NullIf<TypeOf<V>, number>, TablesOf<V> | PostgresOnly> =>
  make(
    call(vectorTypeOf(value) === "vector" ? "vector_norm" : "l2_norm", [vectorNode(value)]),
    resultOf(SqlNumber, value),
  );

/** `avg(v)`: the element-wise average of the vectors in a group. */
export const avg = <L extends string>(
  expr: Expr<OrNullable<ReadonlyArray<number>>, L>,
): Aggregate<Option.Option<ReadonlyArray<number>>, L | PostgresOnly> =>
  Object.assign(
    vectorExpr<Option.Option<ReadonlyArray<number>>, L | PostgresOnly>(
      call("avg", [expr.node]),
      nullable(vectorText),
      typeOf(expr),
    ),
    { propagatesNull: false as const },
  );

/** `sum(v)`: the element-wise sum of the vectors in a group. */
export const sum = <L extends string>(
  expr: Expr<OrNullable<ReadonlyArray<number>>, L>,
): Aggregate<Option.Option<ReadonlyArray<number>>, L | PostgresOnly> =>
  Object.assign(
    vectorExpr<Option.Option<ReadonlyArray<number>>, L | PostgresOnly>(
      call("sum", [expr.node]),
      nullable(vectorText),
      typeOf(expr),
    ),
    { propagatesNull: false as const },
  );

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------

/** What an index orders by, which must match the distance queries use. */
export type Distance = "l2" | "cosine" | "innerProduct" | "l1" | "hamming" | "jaccard";

const opsSuffix: globalThis.Record<Distance, string> = {
  l2: "l2_ops",
  cosine: "cosine_ops",
  innerProduct: "ip_ops",
  l1: "l1_ops",
  hamming: "hamming_ops",
  jaccard: "jaccard_ops",
};

/** The operator class for a column type and distance, e.g. `halfvec_cosine_ops`. */
export const opsFor = (column: AnyExpr, distance: Distance): string =>
  distance === "hamming" || distance === "jaccard"
    ? `bit_${opsSuffix[distance]}`
    : `${typeOf(column)}_${opsSuffix[distance]}`;

export interface HnswOptions {
  readonly distance: Distance;
  /** Connections per layer (16 by default). */
  readonly m?: number;
  /** Candidate list size while building (64 by default). */
  readonly efConstruction?: number;
  /** A partial index. */
  readonly where?: Expr<OrNullable<boolean>, string>;
}

export interface IvfflatOptions {
  readonly distance: Exclude<Distance, "l1" | "jaccard">;
  /** Inverted lists: rows / 1000 up to 1M rows, sqrt(rows) beyond. */
  readonly lists: number;
  readonly where?: Expr<OrNullable<boolean>, string>;
}

type VectorIndex<N extends string> = Index.Index<N, "vector">;

/**
 * An HNSW index on a vector column (or expression), for approximate nearest
 * neighbour search by `distance`. Requires the extension of the database.
 */
export const hnsw = <const N extends string, T extends Table.AnyTable>(
  name: N,
  table: T,
  column: Expr<unknown, Table.Scope<T>>,
  options: HnswOptions,
): VectorIndex<N> =>
  Index.make(name, table, [Index.key(column).op(opsFor(column, options.distance))], {
    using: "hnsw",
    ...definedKeys({
      with:
        options.m !== undefined || options.efConstruction !== undefined
          ? definedKeys({ m: options.m, ef_construction: options.efConstruction })
          : undefined,
      // SAFETY: the condition is over `table`'s columns, as `HnswOptions` types it.
      where: options.where !== undefined ? (options.where as never) : undefined,
    }),
    requires: [extension],
  });

/** An IVFFlat index: quicker to build and smaller than HNSW, with lower recall. */
export const ivfflat = <const N extends string, T extends Table.AnyTable>(
  name: N,
  table: T,
  column: Expr<unknown, Table.Scope<T>>,
  options: IvfflatOptions,
): VectorIndex<N> =>
  Index.make(name, table, [Index.key(column).op(opsFor(column, options.distance))], {
    using: "ivfflat",
    with: { lists: options.lists },
    // SAFETY: the condition is over `table`'s columns, as `IvfflatOptions` types it.
    ...definedKeys({ where: options.where !== undefined ? (options.where as never) : undefined }),
    requires: [extension],
  });

// ---------------------------------------------------------------------------
// Query settings
// ---------------------------------------------------------------------------

export interface SearchSettings {
  /** `hnsw.ef_search`: candidate list size (40 by default). Higher is better recall, slower. */
  readonly efSearch?: number;
  /** `hnsw.iterative_scan`: keep scanning when filters drop results (pgvector 0.8). */
  readonly iterativeScan?: "off" | "strict_order" | "relaxed_order";
  /** `hnsw.max_scan_tuples` (20,000 by default), for iterative scans. */
  readonly maxScanTuples?: number;
  /** `hnsw.scan_mem_multiplier`, a multiple of `work_mem`. */
  readonly scanMemMultiplier?: number;
  /** `ivfflat.probes`: lists to probe (1 by default). */
  readonly probes?: number;
  /** `ivfflat.iterative_scan` (pgvector 0.8). */
  readonly ivfflatIterativeScan?: "off" | "relaxed_order";
  /** `ivfflat.max_probes`, for iterative scans. */
  readonly maxProbes?: number;
}

const settingNames: globalThis.Record<keyof SearchSettings, string> = {
  efSearch: "hnsw.ef_search",
  iterativeScan: "hnsw.iterative_scan",
  maxScanTuples: "hnsw.max_scan_tuples",
  scanMemMultiplier: "hnsw.scan_mem_multiplier",
  probes: "ivfflat.probes",
  ivfflatIterativeScan: "ivfflat.iterative_scan",
  maxProbes: "ivfflat.max_probes",
};

interface WithSearch {
  (
    settings: SearchSettings,
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    settings: SearchSettings,
  ): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient>;
}

/**
 * Run `effect` in a transaction with search settings applied (`SET LOCAL`),
 * so they last for its queries only. Its queries must run on the same
 * `SqlClient` (in a `Db`, on the primary).
 */
export const withSearch: WithSearch =
  // SAFETY: the implementation takes the arguments `WithSearch`'s overloads accept: an effect
  // and settings, or settings alone for a pipeable form.
  ((...args: globalThis.Array<any>) =>
    args.length === 1
      ? (effect: Effect.Effect<any, any, any>) => withSearch(effect, args[0])
      : withLocalSettings(
          args[0],
          definedEntries(args[1] as SearchSettings).map(([key, value]) => [
            settingNames[key as keyof SearchSettings],
            String(value),
          ]),
        )) as any;
