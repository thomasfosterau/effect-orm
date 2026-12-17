/**
 * pgvectorscale: StreamingDiskANN indexes for pgvector columns, with
 * compression (statistical binary quantization) and label filtering.
 * Distances and column types are pgvector's (`Pgvector`).
 *
 *     const docs = Table.make("docs", {
 *       id: Column.bigint().primaryKey(),
 *       embedding: Pgvector.vector(1536),
 *       labels: Column.smallint().array(),
 *     })
 *     const docsEmbedding = Pgvectorscale.diskann("docs_embedding_idx", docs, docs.embedding, {
 *       distance: "cosine",
 *       labels: docs.labels,
 *     })
 *     const app = Database.make("app", Pgvector.extension, Pgvectorscale.extension, docs, docsEmbedding)
 *
 *     db.select().from(docs)
 *       .where(arrayOverlaps(docs.labels, [1, 3]))
 *       .orderBy(Pgvector.cosineDistance(docs.embedding, query))
 *       .limit(10)
 *
 * DiskANN returns rows in a relaxed order: sort the few results again if
 * the order must be exact. Tune recall per transaction with `withSearch`.
 */
import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import * as Extension from "./Extension.ts";
import * as Pgvector from "./Pgvector.ts";
import { withLocalSettings } from "./internal/settings.ts";
import { type OrNullable } from "@thomasfosterau/effect-orm/Expr";
import * as Arr from "effect/Array";
import * as R from "effect/Record";

/** The `vectorscale` extension. It needs pgvector, which the migrator creates first. */
export const extension: Extension.Extension<"vectorscale", "vector"> = Extension.make(
  "vectorscale",
  { requires: [Pgvector.extension] },
);

export interface DiskannOptions<L extends string> {
  /** The distance queries order by: `cosine` (`<=>`), `l2` (`<->`) or `innerProduct` (`<#>`). */
  readonly distance: "cosine" | "l2" | "innerProduct";
  /** A `smallint[]` column of labels, to filter by `&&` in the index scan. */
  readonly labels?: Expr<unknown, L>;
  /** `memory_optimized` (compressed, the default) or `plain`. Inner product needs the former. */
  readonly storageLayout?: "memory_optimized" | "plain";
  /** Neighbours per node (50 by default). */
  readonly numNeighbors?: number;
  /** Search list size while building (100 by default). */
  readonly searchListSize?: number;
  /** Alpha while building (1.2 by default). */
  readonly maxAlpha?: number;
  /** Index only the first dimensions (Matryoshka embeddings); 0 for all. */
  readonly numDimensions?: number;
  /** Bits per dimension for compression (2 below 900 dimensions, 1 above, by default). */
  readonly numBitsPerDimension?: number;
  readonly where?: Expr<OrNullable<boolean>, string>;
}

const ops = { cosine: "cosine", l2: "l2", innerProduct: "innerProduct" } as const;

/** A StreamingDiskANN index on a `vector` column. */
export const diskann = <const N extends string, T extends Table.AnyTable>(
  name: N,
  table: T,
  column: Expr<unknown, Table.Scope<T>>,
  options: DiskannOptions<Table.Scope<T>>,
): Index.Index<N, "vectorscale"> => {
  const withOptions: Record<string, string | number> = {};
  if (options.storageLayout !== undefined) withOptions["storage_layout"] = options.storageLayout;
  if (options.numNeighbors !== undefined) withOptions["num_neighbors"] = options.numNeighbors;
  if (options.searchListSize !== undefined)
    withOptions["search_list_size"] = options.searchListSize;
  if (options.maxAlpha !== undefined) withOptions["max_alpha"] = options.maxAlpha;
  if (options.numDimensions !== undefined) withOptions["num_dimensions"] = options.numDimensions;
  if (options.numBitsPerDimension !== undefined)
    withOptions["num_bits_per_dimension"] = options.numBitsPerDimension;
  return Index.make(
    name,
    table,
    [
      Index.key(column).op(Pgvector.opsFor(column, ops[options.distance])),
      ...(options.labels !== undefined ? [options.labels] : []),
    ],
    {
      using: "diskann",
      ...(Arr.isReadonlyArrayNonEmpty(R.keys(withOptions)) ? { with: withOptions } : {}),
      ...(options.where !== undefined ? { where: options.where as never } : {}),
      requires: [extension],
    },
  ) as Index.Index<N, "vectorscale">;
};

export interface SearchSettings {
  /** `diskann.query_search_list_size`: extra candidates in the graph search (100 by default). */
  readonly searchListSize?: number;
  /** `diskann.query_rescore`: candidates re-ranked by full distance (50 by default; 0 for none). */
  readonly rescore?: number;
}

/** Run `effect` in a transaction with DiskANN query settings (`SET LOCAL`). */
export const withSearch = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  settings: SearchSettings,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  withLocalSettings(effect, [
    ...(settings.searchListSize !== undefined
      ? [["diskann.query_search_list_size", String(settings.searchListSize)] as const]
      : []),
    ...(settings.rescore !== undefined
      ? [["diskann.query_rescore", String(settings.rescore)] as const]
      : []),
  ]);
