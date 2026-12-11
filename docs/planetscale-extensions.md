# PlanetScale Postgres extensions

Every extension PlanetScale Postgres offers (December 2026: Postgres 18.7 and 17.12) has a typed value in `@thomasfosterau/effect-orm-pg`, and those with functions, types or operators of their own have a module. Declare the extension in `Database.make`; the migrator creates it (and its schema) before anything that needs it. Functions and types live on the module (`Pgvector.hnsw`, `Tin.search`); column types are on `Column` too, and each requires its extension of the database.

```ts
import { Database, desc } from "@thomasfosterau/effect-orm";
import { Column, PgCron, Pgvector, Table, Tin, Tinql } from "@thomasfosterau/effect-orm-pg";

const docs = Table.make("docs", {
  id: Column.integer().primaryKey(),
  body: Column.text(),
  embedding: Column.halfvec(1536),
});

export const app = Database.make(
  "app",
  Pgvector.extension,
  Tin.extension,
  PgCron.extension,
  docs,
  Pgvector.hnsw("docs_embedding", docs, docs.embedding, { distance: "cosine" }),
  Tin.index("docs_body", docs, docs.body, { stemmer: "en" }),
  PgCron.job("nightly-vacuum", "0 3 * * *", "VACUUM ANALYZE docs"),
);

db.select({ id: docs.id, score: Tin.score(docs) })
  .from(docs)
  .where(Tin.search(docs.body, Tinql.and("postgres", Tinql.not("mysql"))))
  .orderBy(desc(Tin.score(docs)));
```

## Enabling extensions on the cluster

Some extensions are loaded when the server starts, so PlanetScale must enable them on the cluster (a restart, rolling on production branches) before `CREATE EXTENSION` works: pg_cron, pg_duckdb, pg_hint_plan, pg_squeeze, pg_stat_statements, TimescaleDB, plus pg_partman's background worker and auto_explain, which are configured only. `ClusterExtensions.ensure` in `@thomasfosterau/effect-orm-planetscale` does that from the declaration, through PlanetScale's API, before you migrate:

```ts
import { Branch, ClusterExtensions } from "@thomasfosterau/effect-orm-planetscale";

const main = { database: "app", branch: "main" };
yield *
  ClusterExtensions.ensure(main, app, {
    parameters: { pgconf: { "cron.database_name": "postgres" } },
  });
yield * Branch.migrate(main, app);
```

It enables only what is missing, keeps what is enabled (the API's list replaces the cluster's), waits for the change request to complete, and makes no request when nothing needs enabling. `ClusterExtensions.catalog` lists every extension with its version, whether it needs the cluster, and its module.

## Modules

| Extension                     | Module                           | What it covers                                                                                                                                                                                                                                                                                          |
| ----------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pgvector (`vector`)           | `Pgvector`                       | `vector`, `halfvec`, `sparsevec` columns; distances (`l2`, cosine, inner product, L1, Hamming, Jaccard); `hnsw` and `ivfflat` indexes with the right operator class; `binaryQuantize`, `l2Normalize`, `subvector`, `avg`/`sum`; `withSearch` for `hnsw.ef_search`, iterative scans and `ivfflat.probes` |
| pgvectorscale (`vectorscale`) | `Pgvectorscale`                  | `diskann` indexes (label filtering, storage layout, build options); `withSearch`                                                                                                                                                                                                                        |
| TIN                           | `Tin`, `Tinql`                   | `search` (`==>`), `searchAny`, BM25 `score`/`fullScore`/`maxScore`, `highlight`, `index` with tokenizer options, `scoreInspect`; `Tinql` builds escaped TINQL queries (phrases, fuzzy, boosts, proximity, positions)                                                                                    |
| pg_cron                       | `PgCron`                         | `job` as a schema object (scheduled, rescheduled and unscheduled by the migrator); `jobs`, `runs`, `schedule`, `unschedule`; typed `cron.job` tables                                                                                                                                                    |
| TimescaleDB                   | `Timescaledb`                    | `hypertable` as a schema object (time and hash dimensions, chunk interval); `timeBucket`, `first`, `last`, `histogram`; `showChunks`, `dropChunks`, `size`, `approximateRowCount`                                                                                                                       |
| pg_partman                    | `PgPartman`, `Table.partitionBy` | `PARTITION BY` on Postgres tables; `parent` as a schema object (`create_parent` plus retention settings); `runMaintenance`, `maintenanceCommand` (for a `PgCron.job`), `partitions`, `partitionData`                                                                                                    |
| HypoPG                        | `Hypopg`                         | `explain`: plan a query with hypothetical (declared, unbuilt) indexes and see whether the plan uses them; `estimateSize`                                                                                                                                                                                |
| pg_squeeze                    | `PgSqueeze`                      | `schedule` as a schema object (a row in `squeeze.tables`); `squeezeTable`, `startWorker`, `stopWorker`, `errors`                                                                                                                                                                                        |
| roaringbitmap                 | `Roaringbitmap`                  | `roaringbitmap` column (decodes the binary form too); set operators, `contains`, cardinalities, `range`, `rank`; aggregates                                                                                                                                                                             |
| pg_hint_plan                  | `PgHintPlan`                     | Typed hints (scans, joins, `leading`, `rows`, `parallel`, `set`) and `hinted(...)`, which prefixes an effect's queries with the hint comment                                                                                                                                                            |
| pg_duckdb                     | `PgDuckdb`                       | `readParquet`, `readCsv`, `readJson`, `icebergScan`, `deltaScan` as typed tables to select from; `withForceExecution`; `query` for raw DuckDB SQL                                                                                                                                                       |
| wal2json                      | `Wal2json`                       | Not an extension: `createSlot`, `changes`, `peek` with typed format-2 changes, `row`, `identity`                                                                                                                                                                                                        |
| PostGIS family                | `Postgis`, `Extensions`          | (existing)                                                                                                                                                                                                                                                                                              |
| Postgres contrib              | `Extensions`, `Column`           | Extension values; `citext`, `hstore`, `ltree`, `cube`, `seg`, `isn`, `lo` columns                                                                                                                                                                                                                       |

## Testing

`packages/pg/test/planetscale-extensions.test.ts` checks the SQL every module writes, on PGlite (none of these extensions load into PGlite). `packages/integration/test/suites/pg-ops-extensions.ts` runs pg_cron, HypoPG, pg_partman, pg_squeeze, wal2json and pgvector's `halfvec`/`sparsevec` against a real server where they are installed, and skips with a warning where they aren't. pg_cron needs `shared_preload_libraries = 'pg_cron'` and `cron.database_name` set to the test database; pg_squeeze needs it preloaded too; wal2json needs `wal_level = logical`. TimescaleDB, pg_hint_plan, roaringbitmap, pgvectorscale, pg_duckdb and TIN are covered by the SQL tests only.
