/**
 * Typed values for well-known Postgres extensions, so you import them
 * instead of spelling their names:
 *
 *     const app = Database.make("app", Extensions.pgTrgm, Extensions.citext, users)
 *     Extensions.pgTrgm.with({ schema: "extensions" })
 *
 * An extension with functions of its own has a module, with the extension
 * as its `extension` and the functions beside it: `Postgis.extension` and
 * `Postgis.dwithin`, `Pgvector.extension` and `Pgvector.cosineDistance`.
 * Column types from extensions are on `Column` too (`Column.citext()`,
 * `Column.vector({ dimensions })`), and each requires its extension.
 *
 * Every extension that ships with Postgres (contrib, the procedural
 * languages and their transforms) is here, plus the PostGIS family. The
 * third-party extensions PlanetScale offers have modules of their own:
 * `Pgvector`, `Pgvectorscale`, `Tin` (with `Tinql`), `PgCron`,
 * `Timescaledb`, `PgPartman`, `Hypopg`, `PgSqueeze`, `Roaringbitmap`,
 * `PgHintPlan`, `PgDuckdb` and `Wal2json` (see
 * docs/planetscale-extensions.md). An extension that needs another (`earthdistance` needs `cube`)
 * requires it of the database, and the migrator creates it first. For any
 * other extension, use `Extension.make(name)`.
 */
import * as Extension from "./Extension.ts";
import * as Postgis from "./Postgis.ts";

// Types

/** `citext`: case-insensitive text. */
export const citext: Extension.Extension<"citext"> = Extension.make("citext");
/** `cube`: multi-dimensional cubes and points. */
export const cube: Extension.Extension<"cube"> = Extension.make("cube");
/** `earth_distance` and friends, on `cube` (or `point`). Needs `cube`. */
export const earthdistance: Extension.Extension<"earthdistance", "cube"> = Extension.make(
  "earthdistance",
  { requires: [cube] },
);
/** `hstore`: string key/value maps. */
export const hstore: Extension.Extension<"hstore"> = Extension.make("hstore");
/** Types for international standard numbers: `isbn13`, `ean13`, `upc`, `issn`... */
export const isn: Extension.Extension<"isn"> = Extension.make("isn");
/** The `lo` type and `lo_manage` trigger, for large objects. */
export const lo: Extension.Extension<"lo"> = Extension.make("lo");
/** `ltree`: hierarchical labels such as `a.b.c`. */
export const ltree: Extension.Extension<"ltree"> = Extension.make("ltree");
/** `seg`: line segments and floating point intervals. */
export const seg: Extension.Extension<"seg"> = Extension.make("seg");

// Search and text

/** Trigram similarity (`similarity`, `%`) and `gin_trgm_ops` / `gist_trgm_ops`. */
export const pgTrgm: Extension.Extension<"pg_trgm"> = Extension.make("pg_trgm");
/** `soundex`, `levenshtein`, `metaphone` and friends. */
export const fuzzystrmatch: Extension.Extension<"fuzzystrmatch"> = Extension.make("fuzzystrmatch");
/** `unaccent`, a text search dictionary that removes accents. */
export const unaccent: Extension.Extension<"unaccent"> = Extension.make("unaccent");
/** An example text search dictionary for integers. */
export const dictInt: Extension.Extension<"dict_int"> = Extension.make("dict_int");
/** An example synonym text search dictionary. */
export const dictXsyn: Extension.Extension<"dict_xsyn"> = Extension.make("dict_xsyn");

// Arrays and aggregates

/** Functions and operators for arrays of integers, and their GiST / GIN operator classes. */
export const intarray: Extension.Extension<"intarray"> = Extension.make("intarray");
/** `int_array_aggregate` and `int_array_enum` (kept for compatibility). */
export const intagg: Extension.Extension<"intagg"> = Extension.make("intagg");

// Indexes and sampling

/** The `bloom` index access method. */
export const bloom: Extension.Extension<"bloom"> = Extension.make("bloom");
/** GIN operator classes for scalar types, to mix them with arrays or jsonb in one index. */
export const btreeGin: Extension.Extension<"btree_gin"> = Extension.make("btree_gin");
/** GiST operator classes for scalar types, e.g. for exclusion constraints. */
export const btreeGist: Extension.Extension<"btree_gist"> = Extension.make("btree_gist");
/** The `SYSTEM_ROWS` sampling method for `TABLESAMPLE`. */
export const tsmSystemRows: Extension.Extension<"tsm_system_rows"> =
  Extension.make("tsm_system_rows");
/** The `SYSTEM_TIME` sampling method for `TABLESAMPLE`. */
export const tsmSystemTime: Extension.Extension<"tsm_system_time"> =
  Extension.make("tsm_system_time");

// Functions

/** `crypt`, `digest`, `hmac`, `pgp_*` and `gen_random_bytes`. */
export const pgcrypto: Extension.Extension<"pgcrypto"> = Extension.make("pgcrypto");
/** `uuid_generate_v1()` ... `v5()`. (`gen_random_uuid()` is built in since Postgres 13.) */
export const uuidOssp: Extension.Extension<"uuid-ossp"> = Extension.make("uuid-ossp");
/** `crosstab`, `normal_rand` and `connectby`. */
export const tablefunc: Extension.Extension<"tablefunc"> = Extension.make("tablefunc");
/** XPath queries and XSLT (deprecated in favour of the built-in XML functions). */
export const xml2: Extension.Extension<"xml2"> = Extension.make("xml2");
/** Information about the client's SSL certificate. */
export const sslinfo: Extension.Extension<"sslinfo"> = Extension.make("sslinfo");

// Triggers

/** `triggered_change_notification`, a trigger that sends NOTIFY on changes. */
export const tcn: Extension.Extension<"tcn"> = Extension.make("tcn");
/** `autoinc()`, a trigger that fills a column from a sequence. */
export const autoinc: Extension.Extension<"autoinc"> = Extension.make("autoinc");
/** `insert_username()`, a trigger that records who changed a row. */
export const insertUsername: Extension.Extension<"insert_username"> =
  Extension.make("insert_username");
/** `moddatetime()`, a trigger that stamps the modification time. */
export const moddatetime: Extension.Extension<"moddatetime"> = Extension.make("moddatetime");
/** `check_primary_key()` and `check_foreign_key()`, referential integrity triggers. */
export const refint: Extension.Extension<"refint"> = Extension.make("refint");

// Foreign data

/** A foreign data wrapper for other Postgres servers. */
export const postgresFdw: Extension.Extension<"postgres_fdw"> = Extension.make("postgres_fdw");
/** A foreign data wrapper for files on the server. */
export const fileFdw: Extension.Extension<"file_fdw"> = Extension.make("file_fdw");
/** Queries on other Postgres databases. */
export const dblink: Extension.Extension<"dblink"> = Extension.make("dblink");

// Statistics and inspection

/** Query statistics (`pg_stat_statements`). Needs `shared_preload_libraries` on the server. */
export const pgStatStatements: Extension.Extension<"pg_stat_statements"> =
  Extension.make("pg_stat_statements");
/** The state of the shared buffer cache. */
export const pgBuffercache: Extension.Extension<"pg_buffercache"> =
  Extension.make("pg_buffercache");
/** The free space map. */
export const pgFreespacemap: Extension.Extension<"pg_freespacemap"> =
  Extension.make("pg_freespacemap");
/** Load relations into the buffer cache. */
export const pgPrewarm: Extension.Extension<"pg_prewarm"> = Extension.make("pg_prewarm");
/** The visibility map, and functions to check it. */
export const pgVisibility: Extension.Extension<"pg_visibility"> = Extension.make("pg_visibility");
/** The row locks held on a table. */
export const pgrowlocks: Extension.Extension<"pgrowlocks"> = Extension.make("pgrowlocks");
/** Tuple-level statistics. */
export const pgstattuple: Extension.Extension<"pgstattuple"> = Extension.make("pgstattuple");
/** Low-level inspection of database pages. */
export const pageinspect: Extension.Extension<"pageinspect"> = Extension.make("pageinspect");
/** Verify the consistency of tables and indexes. */
export const amcheck: Extension.Extension<"amcheck"> = Extension.make("amcheck");
/** Low-level surgery on damaged relations. */
export const pgSurgery: Extension.Extension<"pg_surgery"> = Extension.make("pg_surgery");
/** Low-level WAL inspection. Postgres 15 and later. */
export const pgWalinspect: Extension.Extension<"pg_walinspect"> = Extension.make("pg_walinspect");
/** Inspect logical decoding components. Postgres 18 and later. */
export const pgLogicalinspect: Extension.Extension<"pg_logicalinspect"> =
  Extension.make("pg_logicalinspect");
/** File functions for pgAdmin. Postgres 16 and earlier (removed in 17). */
export const adminpack: Extension.Extension<"adminpack"> = Extension.make("adminpack");
/** Inspect `old_snapshot_threshold` state. Postgres 16 and earlier (removed in 17). */
export const oldSnapshot: Extension.Extension<"old_snapshot"> = Extension.make("old_snapshot");

// Procedural languages

/** PL/pgSQL. Installed in every database already; declaring it is harmless. */
export const plpgsql: Extension.Extension<"plpgsql"> = Extension.make("plpgsql");
/** PL/Perl, trusted. */
export const plperl: Extension.Extension<"plperl"> = Extension.make("plperl");
/** PL/PerlU, untrusted. */
export const plperlu: Extension.Extension<"plperlu"> = Extension.make("plperlu");
/** PL/Python 3, untrusted. */
export const plpython3u: Extension.Extension<"plpython3u"> = Extension.make("plpython3u");
/** PL/Tcl, trusted. */
export const pltcl: Extension.Extension<"pltcl"> = Extension.make("pltcl");
/** PL/TclU, untrusted. */
export const pltclu: Extension.Extension<"pltclu"> = Extension.make("pltclu");

// Transforms between types and procedural languages

/** `boolean` to and from Perl, for PL/Perl. Needs `plperl`. */
export const boolPlperl: Extension.Extension<"bool_plperl", "plperl"> = Extension.make(
  "bool_plperl",
  { requires: [plperl] },
);
/** `boolean` to and from Perl, for PL/PerlU. Needs `plperlu`. */
export const boolPlperlu: Extension.Extension<"bool_plperlu", "plperlu"> = Extension.make(
  "bool_plperlu",
  { requires: [plperlu] },
);
/** `hstore` to and from Perl hashes, for PL/Perl. Needs `hstore` and `plperl`. */
export const hstorePlperl: Extension.Extension<"hstore_plperl", "hstore" | "plperl"> =
  Extension.make("hstore_plperl", { requires: [hstore, plperl] });
/** `hstore` to and from Perl hashes, for PL/PerlU. Needs `hstore` and `plperlu`. */
export const hstorePlperlu: Extension.Extension<"hstore_plperlu", "hstore" | "plperlu"> =
  Extension.make("hstore_plperlu", { requires: [hstore, plperlu] });
/** `hstore` to and from Python dicts, for PL/Python. Needs `hstore` and `plpython3u`. */
export const hstorePlpython3u: Extension.Extension<"hstore_plpython3u", "hstore" | "plpython3u"> =
  Extension.make("hstore_plpython3u", { requires: [hstore, plpython3u] });
/** `jsonb` to and from Perl, for PL/Perl. Needs `plperl`. */
export const jsonbPlperl: Extension.Extension<"jsonb_plperl", "plperl"> = Extension.make(
  "jsonb_plperl",
  { requires: [plperl] },
);
/** `jsonb` to and from Perl, for PL/PerlU. Needs `plperlu`. */
export const jsonbPlperlu: Extension.Extension<"jsonb_plperlu", "plperlu"> = Extension.make(
  "jsonb_plperlu",
  { requires: [plperlu] },
);
/** `jsonb` to and from Python, for PL/Python. Needs `plpython3u`. */
export const jsonbPlpython3u: Extension.Extension<"jsonb_plpython3u", "plpython3u"> =
  Extension.make("jsonb_plpython3u", { requires: [plpython3u] });
/** `ltree` to Python lists, for PL/Python. Needs `ltree` and `plpython3u`. */
export const ltreePlpython3u: Extension.Extension<"ltree_plpython3u", "ltree" | "plpython3u"> =
  Extension.make("ltree_plpython3u", { requires: [ltree, plpython3u] });

// PostGIS (not shipped with Postgres). PostGIS itself is `Postgis.extension`.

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
/** PostGIS 3D and advanced 2D functions, on SFCGAL. Needs `Postgis.extension`. */
export const postgisSfcgal: Extension.Extension<"postgis_sfcgal", "postgis"> = Extension.make(
  "postgis_sfcgal",
  { requires: [Postgis.extension] },
);
/** PostGIS geocoder for US TIGER data. Needs `Postgis.extension` and `fuzzystrmatch`. */
export const postgisTigerGeocoder: Extension.Extension<
  "postgis_tiger_geocoder",
  "postgis" | "fuzzystrmatch"
> = Extension.make("postgis_tiger_geocoder", { requires: [Postgis.extension, fuzzystrmatch] });
/** Parse addresses into their parts (ships with PostGIS). */
export const addressStandardizer: Extension.Extension<"address_standardizer"> =
  Extension.make("address_standardizer");
/** US rules and lexicons for `address_standardizer`. */
export const addressStandardizerDataUs: Extension.Extension<"address_standardizer_data_us"> =
  Extension.make("address_standardizer_data_us");
