/**
 * Typed values for well-known Postgres extensions, so you import them
 * instead of spelling their names:
 *
 *     const app = Database.make("app", Extensions.pgTrgm, Extensions.citext, users)
 *     Extensions.pgTrgm.with({ schema: "extensions" })
 *
 * An extension with column types and functions of its own lives in its own
 * module, as that module's `extension`: PostGIS is `Postgis.extension`.
 *
 * An extension that needs another (`postgisTopology` needs
 * `Postgis.extension`) requires it of the database, and the migrator
 * creates it first. For any other extension, use `Extension.make(name)`.
 */
import * as Extension from "./Extension.ts";
import * as Postgis from "./Postgis.ts";

// PostGIS

/** PostGIS topology types and functions. Needs `Postgis.extension`. */
export const postgisTopology: Extension.Extension<"postgis_topology", "postgis"> = Extension.make(
  "postgis_topology",
  { requires: [Postgis.extension] },
);
/** PostGIS raster support. Needs `Postgis.extension`. */
export const postgisRaster: Extension.Extension<"postgis_raster", "postgis"> = Extension.make(
  "postgis_raster",
  { requires: [Postgis.extension] },
);

// Search and similarity

/** pgvector: the `vector` type, distance operators and HNSW / IVFFlat indexes. */
export const vector: Extension.Extension<"vector"> = Extension.make("vector");
/** Trigram similarity (`similarity`, `%`) and `gin_trgm_ops` / `gist_trgm_ops`. */
export const pgTrgm: Extension.Extension<"pg_trgm"> = Extension.make("pg_trgm");
/** `soundex`, `levenshtein`, `metaphone` and friends. */
export const fuzzystrmatch: Extension.Extension<"fuzzystrmatch"> = Extension.make("fuzzystrmatch");
/** `unaccent`, a text search dictionary that removes accents. */
export const unaccent: Extension.Extension<"unaccent"> = Extension.make("unaccent");

// Types

/** `citext`: case-insensitive text. */
export const citext: Extension.Extension<"citext"> = Extension.make("citext");
/** `hstore`: string key/value maps. */
export const hstore: Extension.Extension<"hstore"> = Extension.make("hstore");
/** `ltree`: hierarchical labels such as `a.b.c`. */
export const ltree: Extension.Extension<"ltree"> = Extension.make("ltree");
/** `cube`: multi-dimensional cubes and points. */
export const cube: Extension.Extension<"cube"> = Extension.make("cube");
/** `earth_distance` and friends, on `cube`. Needs `cube`. */
export const earthdistance: Extension.Extension<"earthdistance", "cube"> = Extension.make(
  "earthdistance",
  { requires: [cube] },
);
/** Functions and operators for arrays of integers, and their GiST / GIN operator classes. */
export const intarray: Extension.Extension<"intarray"> = Extension.make("intarray");

// Indexes

/** GIN operator classes for scalar types, to mix them with arrays or jsonb in one index. */
export const btreeGin: Extension.Extension<"btree_gin"> = Extension.make("btree_gin");
/** GiST operator classes for scalar types, e.g. for exclusion constraints. */
export const btreeGist: Extension.Extension<"btree_gist"> = Extension.make("btree_gist");

// Functions

/** `crypt`, `digest`, `hmac`, `pgp_*` and `gen_random_bytes`. */
export const pgcrypto: Extension.Extension<"pgcrypto"> = Extension.make("pgcrypto");
/** `uuid_generate_v1()` ... `v5()`. (`gen_random_uuid()` is built in since Postgres 13.) */
export const uuidOssp: Extension.Extension<"uuid-ossp"> = Extension.make("uuid-ossp");
/** `crosstab` and `connectby`. */
export const tablefunc: Extension.Extension<"tablefunc"> = Extension.make("tablefunc");
/** Query statistics (`pg_stat_statements`). Needs `shared_preload_libraries` on the server. */
export const pgStatStatements: Extension.Extension<"pg_stat_statements"> =
  Extension.make("pg_stat_statements");
