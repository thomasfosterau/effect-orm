# Roadmap: Drizzle feature parity

This is the plan for taking effect-orm from prototype to a library you could choose over Drizzle ORM. "Parity" means a Drizzle user finds every feature they rely on, either under the same idea or under a deliberate, documented Effect-native alternative.

The baseline is **Drizzle ORM / Drizzle Kit v1.0.0-rc.6** (November 2026), checked against [orm.drizzle.team](https://orm.drizzle.team/docs/latest-releases) on 2026-12-05. The audit of this repository is against `main` at `101aa8b`.

The direction stays the one the prototype set:

- A **Drizzle-style SQL builder** is the primary API. A relational query API (`findMany({ with })`) is a deliberate deferral, planned last (Phase 8).
- The entry point is **`Client`**, built over **declared databases** (`Database.make`), with **several databases per client** and **read replicas**.
- **Migrations are driven by a state table** and cover more than tables: views, indexes, types, functions, triggers, raw objects.
- **Migrations should never need hand-written SQL.** Extensions, data migrations and expand/contract changes are declared and planned by the migrator. This is the headline differentiator (Phase 3).
- Every query is an `Effect`, every column is a `Schema` codec, errors are typed.

## Contents

1. [Where we are](#1-where-we-are)
2. [Gap analysis](#2-gap-analysis)
3. [Where we deliberately differ from Drizzle](#3-where-we-deliberately-differ-from-drizzle)
4. [Phases](#4-phases)
5. [Out of scope](#5-out-of-scope)
6. [Open questions](#6-open-questions)

## 1. Where we are

What exists today, by package:

| Area          | Today                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Dialects      | SQLite (`@effect/sql-sqlite-node`), Postgres (tested on PGlite, any `effect/sql` Postgres client in production). No MySQL, MSSQL, CockroachDB, SingleStore.                                                                                                                                                                                                                                      |
| Tables        | `Table.make`, `Table.alias`, column `named`, `nullable` (NOT NULL by default), `primaryKey`, `autoIncrement`, `unique`, `default`, `defaultSql`, `defaultFn`, single-column `references`. Derived `selectSchema` / `insertSchema` / `updateSchema` / `jsonSchema`, and `modelFields` for `effect/schema` `Model.Class`.                                                                          |
| Column types  | SQLite: integer, real, text, literals, boolean, timestamp, json. Postgres: smallint, integer, bigint (as `bigint` or number), real, doublePrecision, numeric (`BigDecimal`, number or text), text, varchar, boolean, uuid, date, bytea, tsvector, vector, literals, timestamptz, jsonb, enum, domain. Anything else via `custom(sqlType, codec)`.                                                |
| Other objects | Views typed from a query, indexes (unique, partial), triggers, Postgres functions, enum and domain types, `SchemaObject.raw`.                                                                                                                                                                                                                                                                    |
| Select        | `select` (full or partial), `from`, `innerJoin`, `leftJoin`, `where`, `groupBy`, `having`, `orderBy`, `limit`, `offset`, `distinct`, `.first()`, `.one()`, `toSQL()`.                                                                                                                                                                                                                            |
| Expressions   | `eq ne gt gte lt lte like isNull isNotNull inArray between and or not`, `count countDistinct sum avg min max`, `asc desc`, typed `sql` template with `.as(schema)`.                                                                                                                                                                                                                              |
| Writes        | `insert().values()` (single and batch), `onConflictDoNothing`, `onConflictDoUpdate` with `excluded`, `update().set()`, `deleteFrom()`, `returning()` (full or partial), and the `.where()` / `.all()` guard against accidental full-table writes.                                                                                                                                                |
| Client        | Routing by table to its declared database, replicas round robin, primary for writes and transactions, `Client.Service` with `Db.layer` (also provides `SqlClient` for the default database), automatic read-your-writes per request (`Client.request`, `Client.middleware`), `.primary()` / `Client.primary`, per-database `db.<name>`, `transaction` with nested savepoints (via `effect/sql`). |
| Migrations    | State table `_effect_orm_schema`, snapshot diff, dependency ordering, recreating invalidated dependents, in-place alters where possible, `UnsupportedChangeError`, `DestructiveMigrationError`, `plan` (dry run), `history`, Postgres advisory lock.                                                                                                                                             |
| Observability | One span per query (`SELECT users`, `db.operation.name`, `db.collection.name`, configurable name) and per migration; per-query metrics (count, duration) and `Observability.onQuery` hooks.                                                                                                                                                                                                      |
| Types         | Scope checking for every clause, `TableNotInQuery`, outer-join nullability, self-join aliasing, typed inserts/updates, cross-database checks, typed views.                                                                                                                                                                                                                                       |

## 2. Gap analysis

Status: ✅ done · 🟡 partial · ❌ missing · ⏸ deliberately deferred · ↔ done differently on purpose. The phase column points into [section 4](#4-phases).

### 2.1 Dialects and drivers

| Drizzle                                                       | Status | Notes                                                                                                             | Phase |
| ------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------- | ----- |
| PostgreSQL                                                    | 🟡     | Works, but only tested on PGlite. Needs a real-server suite on `@effect/sql-pg`.                                  | 1     |
| SQLite                                                        | 🟡     | Node driver only. libSQL / Turso, Bun, D1, Durable Objects, Expo, OP-SQLite are all Drizzle drivers.              | 6     |
| MySQL                                                         | ❌     | `@effect/sql-mysql2` exists, so this is mostly a dialect, column set and migrator.                                | 6     |
| MSSQL                                                         | ❌     | New in Drizzle v1. `@effect/sql-mssql` exists.                                                                    | 6     |
| CockroachDB                                                   | ❌     | New in Drizzle v1. Mostly the Postgres dialect with a different migrator (no transactional DDL for some changes). | 6     |
| SingleStore                                                   | ❌     | Low priority.                                                                                                     | 9     |
| Serverless HTTP drivers (Neon, Vercel, Data API, PlanetScale) | ❌     | Depends on `effect/sql` clients existing for them. We should not write our own drivers.                           | 6     |
| Drizzle Proxy (custom HTTP driver)                            | ❌     | Equivalent: a `SqlClient` built from a function.                                                                  | 5     |

### 2.2 Schema declaration

| Drizzle                                                                                                                                                         | Status | Notes                                                                                                                                                                                       | Phase |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Column types (full Postgres set: smallint, serial, numeric/decimal, real, bytea, char, json, time, date, interval, point, line, inet, cidr, macaddr, vector...) | 🟡     | Named: smallint, numeric (`BigDecimal`), real, bytea, date, tsvector, vector, `bigint` (as `bigint` or number). Still missing: serial, char, time, interval, inet/cidr/macaddr, point/line. | 2     |
| Array columns (`column.array('[][]')`)                                                                                                                          | ✅     | `.array()` on any Postgres column, repeatable for more dimensions; JS array defaults render as array literals. SQLite refuses them.                                                         | 2     |
| `$type<T>()` (type-only narrowing)                                                                                                                              | ↔      | We use a real codec (`json(Schema)`, `literals`). A brand helper may still be useful.                                                                                                       | 2     |
| `.default`, `.defaultNow`, `.defaultRandom`, `$defaultFn`                                                                                                       | ✅     | Via `default`, `defaultSql`, `defaultFn`. Add `defaultNow()` / `defaultRandom()` sugar.                                                                                                     | 2     |
| `$onUpdate` / `$onUpdateFn`                                                                                                                                     | ❌     | Application-side value on every update.                                                                                                                                                     | 2     |
| Identity columns (`generatedAlwaysAsIdentity`, by default)                                                                                                      | ❌     | `autoIncrement` maps to SQLite rowid today.                                                                                                                                                 | 2     |
| Generated columns (`generatedAlwaysAs(sql)`, stored/virtual)                                                                                                    | ✅     | `.generatedAlwaysAs(sql \| expr \| () => expr, { mode })`; left out of `Insert`/`Update` and their schemas.                                                                                 | 2     |
| Composite primary keys                                                                                                                                          | ✅     | `Constraint.primaryKey` in `Table.make`'s constraints.                                                                                                                                      | 2     |
| Foreign keys: composite, named, `onDelete` / `onUpdate` actions                                                                                                 | ✅     | `Constraint.foreignKey`, and `references(() => col, { onDelete, onUpdate, name })`.                                                                                                         | 2     |
| Unique constraints: composite, named, `nullsNotDistinct`                                                                                                        | ✅     | `Constraint.unique(name).on(...)`, `.nullsNotDistinct()` on Postgres 15+.                                                                                                                   | 2     |
| Check constraints                                                                                                                                               | ✅     | `Constraint.check(name, expr)`.                                                                                                                                                             | 2     |
| Indexes: expression, `using` method, `with`, `concurrently`, ordering, nulls first/last                                                                         | ✅     | `Index.key(expr).op(...).desc().nullsLast()`, `{ using, with }`. `concurrently` waits for online-safe DDL (phase 3).                                                                        | 2     |
| Enums                                                                                                                                                           | ✅     | Postgres `Type.enum`. MySQL inline enums come with the dialect.                                                                                                                             | —     |
| Postgres schemas (namespaces, `pgSchema`)                                                                                                                       | ✅     | `PgSchema.make("core")` with `.table`, `.view`, `.enum`, `.domain`, `.function`; created and dropped by the migrator. Sequences wait for item 6.                                            | 2     |
| Sequences                                                                                                                                                       | 🟡     | Only via `SchemaObject.raw`.                                                                                                                                                                | 2     |
| Views                                                                                                                                                           | ✅     | Typed from a query. Add `existing()` (declared, not managed) and view options (`securityInvoker`, `checkOption`).                                                                           | 2     |
| Materialized views (+ `refresh`)                                                                                                                                | ✅     | `MaterializedView.make` (Postgres), `refresh({ concurrently })`, indexes on it.                                                                                                             | 2     |
| Row-level security: `withRLS`, `pgPolicy`, `pgRole`, Neon and Supabase helpers                                                                                  | ❌     |                                                                                                                                                                                             | 7     |
| Casing (`snakeCase.table(...)`)                                                                                                                                 | ❌     | Today every column is `named(...)` by hand.                                                                                                                                                 | 2     |
| Table and column comments                                                                                                                                       | ❌     |                                                                                                                                                                                             | 2     |
| SQLite: `STRICT`, `WITHOUT ROWID`, blob                                                                                                                         | ❌     |                                                                                                                                                                                             | 2     |

### 2.3 Querying

| Drizzle                                                                                                                                                                    | Status | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Phase |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `select`, partial select, `selectDistinct`                                                                                                                                 | ✅     |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | —     |
| `selectDistinctOn` (Postgres)                                                                                                                                              | ✅     | `db.selectDistinctOn([cols], selection?)`. The leading `orderBy` terms are not checked against `ON`.                                                                                                                                                                                                                                                                                                                                                                                                | 1     |
| Nested selection objects (`{ author: { id, name } }`)                                                                                                                      | ❌     | Drizzle nests and makes the whole object nullable on outer joins.                                                                                                                                                                                                                                                                                                                                                                                                                                   | 1     |
| `getColumns(table)`                                                                                                                                                        | ✅     | `Table.getColumns` / `getName` / `getConfig` (tables, aliases, views), `View.getConfig`.                                                                                                                                                                                                                                                                                                                                                                                                            | 1     |
| `rightJoin`, `fullJoin`, `crossJoin`                                                                                                                                       | ✅     | A right join makes the tables before it nullable, a full join both sides. `using(...)`/`natural()` in place of `on`.                                                                                                                                                                                                                                                                                                                                                                                | 1     |
| Lateral joins (`innerJoinLateral`, `leftJoinLateral`, `crossJoinLateral`)                                                                                                  | ✅     | Over `query.as(alias)`; a correlated subquery can only be joined laterally. Postgres only.                                                                                                                                                                                                                                                                                                                                                                                                          | 1     |
| Subqueries (`.as('sq')` as a table, scalar subqueries, `inArray(col, subquery)`, `exists`)                                                                                 | ✅     | `query.as(alias)` in FROM and joins, `scalar`, `exists`/`notExists`, `inArray`/`notInArray` over a subquery. Correlation is declared with `.correlate(table)`. Row values (`row(a, b)` against rows, tuples and tuple `IN` lists) on both dialects; `Postgres.any`/`Postgres.all` over subqueries and arrays. Sources: `Query.values` (both dialects), `Postgres.generateSeries`, `Postgres.unnest` (`WITH ORDINALITY`), `Postgres.rowsFrom` (`ROWS FROM`), `Postgres.tableSample` (`TABLESAMPLE`). | 1     |
| CTEs (`$with`, `with`), including data-modifying CTEs                                                                                                                      | ✅     | `db.with(query.as(name)).select()...`; `query.as(name, { materialized })` for `AS [NOT] MATERIALIZED`; Postgres data-modifying CTEs from `insert/update/delete ... returning(...).as(name)`, hoisted into the reading query's `WITH`.                                                                                                                                                                                                                                                               | 1     |
| Recursive CTEs                                                                                                                                                             | ✅     | `Query.recursive(name, base, (self) => step, { distinct, search, cycle })`: typed by the base, hoisted into `WITH RECURSIVE` automatically; Postgres `SEARCH`/`CYCLE` add typed columns.                                                                                                                                                                                                                                                                                                            | 1     |
| Window functions (`over`, partitions, frames)                                                                                                                              | ✅     | `rowNumber().over({ partitionBy, orderBy, frame })`, also `rank`, `denseRank`, `percentRank`, `cumeDist`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, `nthValue`, and `count`/`sum`/`avg`/`min`/`max` `.over(...)`. Typed out of WHERE, GROUP BY, HAVING and joins. Frames take `exclude`; aggregates take `.filter(...)`. A named window (`WINDOW w AS`) is a shared spec object.                                                                                                           | 1     |
| Set operations (`union`, `unionAll`, `intersect`, `except`, `...All`)                                                                                                      | ✅     | Methods and functions, left-associative; fields matched by name. `orderBy` on the result takes field names. `intersectAll` / `exceptAll` are Postgres only.                                                                                                                                                                                                                                                                                                                                         | 1     |
| Operators: `ilike`, `notLike`, `notIlike`, `notInArray`, `notBetween`, `exists`, `notExists`, `arrayContains`, `arrayContained`, `arrayOverlaps`                           | ✅     | Postgres array operators included, and array values (`Postgres.array`, `at`, `slice`, `arrayLength`, `cardinality`, `arrayPosition`...). `ilike` renders `lower(a) LIKE lower(b)` on SQLite.                                                                                                                                                                                                                                                                                                        | 1     |
| Search operators (Postgres): full-text (`@@`, `websearch_to_tsquery`, `ts_rank`, `ts_headline`), trigram (`similarity`, `%`), vector distance (`<->`, `<=>`, `<#>`, `<+>`) | ✅     | `Pg.Search`, typed over `tsvector`, `regconfig` and `vector` columns.                                                                                                                                                                                                                                                                                                                                                                                                                               | 1     |
| Aggregates: `avgDistinct`, `sumDistinct`                                                                                                                                   | ✅     | `countDistinct`, `sumDistinct`, `avgDistinct`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 1     |
| Aggregates: `FILTER (WHERE ...)`, ordered aggregates, `string_agg`/`group_concat`, `array_agg`, `bool_and`/`bool_or`                                                       | ✅     | `.filter(p)` on any aggregate; `stringAgg(e, sep, { orderBy })` on both dialects; `Pg.Postgres.arrayAgg`, `boolAnd`, `boolOr`, statistics (`stddev`, `variance`, `corr`, `covar*`, `regr*`), ordered-set `percentileCont`/`percentileDisc`/`mode`, hypothetical-set `hypotheticalRank`/`DenseRank`/`PercentRank`/`CumeDist`. Grouping sets (`Postgres.rollup`/`cube`/`groupingSets` in `groupBy`, the grouped tables nullable in the result; `grouping()`).                                         | 1     |
| `$count(table, filter)` (also as subquery and in extras)                                                                                                                   | ❌     |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 1     |
| Typed `sql` template, `sql.raw`, `sql.placeholder`, `.mapWith`, `.as`                                                                                                      | 🟡     | `sql`, `.as` / `.mapWith`, `sql.raw`, `sql.identifier`, `sql.join`, `sql.empty`. Missing placeholders.                                                                                                                                                                                                                                                                                                                                                                                              | 1     |
| Row locking (`for('update', { noWait, skipLocked, of })`)                                                                                                                  | ✅     | Postgres only; a locking read runs on the primary.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 1     |
| Dynamic query building (`$dynamic()`)                                                                                                                                      | ↔      | Our builders are immutable and multi-call by default, so `$dynamic` is unnecessary. We still need exported generic types for helpers (`SelectQuery.Any`, `withPagination(qb)`).                                                                                                                                                                                                                                                                                                                     | 1     |
| Standalone `QueryBuilder` (build SQL without a client)                                                                                                                     | 🟡     | `toSQL()` exists on bound queries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 1     |
| Insert: `values`, `returning`, `onConflictDoNothing`, `onConflictDoUpdate`                                                                                                 | ✅     | `targetWhere` / `setWhere` (and `where` on `onConflictDoNothing`) included; Postgres `target: { constraint }` (`ON CONFLICT ON CONSTRAINT`); SQLite `.or(action)` (`INSERT/UPDATE OR REPLACE/IGNORE/...`).                                                                                                                                                                                                                                                                                          | —     |
| Insert: `insert ... select`, `onDuplicateKeyUpdate` (MySQL), `$returningId` (MySQL)                                                                                        | 🟡     | `insert(t).select(query)`, typed against the columns; the MySQL items don't apply.                                                                                                                                                                                                                                                                                                                                                                                                                  | 1     |
| Update: `update ... from`, joins in update, `limit`/`orderBy` (MySQL/SQLite)                                                                                               | 🟡     | `update(t).from(other).set(...).where(...)` on both dialects; `limit`/`orderBy` to come.                                                                                                                                                                                                                                                                                                                                                                                                            | 1     |
| Delete: `using`, `limit`/`orderBy`                                                                                                                                         | 🟡     | `deleteFrom(t).using(other)` (Postgres); `limit`/`orderBy` to come.                                                                                                                                                                                                                                                                                                                                                                                                                                 | 1     |
| `MERGE` (Postgres 15+)                                                                                                                                                     | ✅     | `db.mergeInto(t).using(source, on)` with `whenMatched` / `whenNotMatched` / `whenNotMatchedBySource` clauses, each typed to what it may read; `returning` with `Postgres.mergeAction()` (Postgres 17+).                                                                                                                                                                                                                                                                                             | 1     |
| SQL comments / tags (`.comment()`, sqlcommenter)                                                                                                                           | ❌     | Fits naturally with span attributes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 5     |

### 2.4 Runtime

| Drizzle                                                                            | Status | Notes                                                                                                                                                                                                                           | Phase |
| ---------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Transactions, nested savepoints, rollback                                          | ✅     | Via `effect/sql`. Rollback is just failing the effect.                                                                                                                                                                          | —     |
| Transaction config: isolation level, access mode, deferrable                       | ✅     | `db.transaction(effect, { isolationLevel, accessMode, deferrable })` on Postgres, `{ behavior }` on SQLite, rendered into the `BEGIN` (Effect's `BeginTransaction`).                                                            | 5     |
| Prepared statements (`.prepare()`, `sql.placeholder`, `.execute(params)`)          | ❌     | We should compile once and cache the SQL text and codecs; real server-side preparation depends on the driver.                                                                                                                   | 5     |
| Batch API (`db.batch`), `pipeline`, `parallel`                                     | 🟡     | `db.batch` done, on `sql.batch`: atomic everywhere, one round trip on Postgres, libSQL and D1. In Effect, `parallel` is `Effect.all` with concurrency; `batch` is a transaction plus one round trip where the driver allows it. | 5     |
| `bulkInsert` (chunked) and `bulkUpdate` (via `unnest`)                             | ❌     |                                                                                                                                                                                                                                 | 5     |
| Read replicas (`withReplicas`, `$replica`)                                         | ↔      | Ours goes further: several databases per client and context-driven routing. Drizzle v1 now sends reads to the primary by default and opts in with `db.$replica`. We keep replicas as the default (decided 2026-12-05).          | 5     |
| Query cache (`cache`, `withCache`)                                                 | ❌     | Use Effect's `Cache` / `Request` machinery rather than a pluggable KV interface.                                                                                                                                                | 5     |
| Logger                                                                             | 🟡     | Spans exist; a `Logger`-level query log is missing.                                                                                                                                                                             | 5     |
| Error type with params redacted by default (`DrizzleQueryError`, `paramsInErrors`) | 🟡     | Typed errors exist; redaction policy is unspecified.                                                                                                                                                                            | 5     |
| JIT row mappers (`jit: true`)                                                      | ❌     | Equivalent: precompile the decode schema per query shape. Measure first.                                                                                                                                                        | 5     |

### 2.5 Migrations and tooling (Drizzle Kit)

| Drizzle Kit                                                                                      | Status | Notes                                                                                                                        | Phase |
| ------------------------------------------------------------------------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------- | ----- |
| `migrate` (apply generated files)                                                                | ↔      | Ours applies the declaration directly, driven by the state table. Generated files come in Phase 4 for teams that review SQL. | 4     |
| `push` (sync schema without files)                                                               | ✅     | `Migrator.apply` is effectively `push`, with destructive guard.                                                              | —     |
| `push --explain`                                                                                 | ✅     | `Migrator.plan`.                                                                                                             | —     |
| `generate` (SQL migration folders, `<timestamp>_<name>/migration.sql` + `snapshot.json`)         | ✅     | `effect-orm generate`, and `EffectOrm.Schema` in Alchemy stacks.                                                             | 4     |
| Rename prompts / `--hints`                                                                       | ❌     | We want declarative hints (`renamedFrom`), which double as expand/contract transitions.                                      | 3     |
| Custom / data migrations (empty migration to fill in)                                            | 🟡     | `Database.add` steps run by `Migrator.apply`; `effect-orm generate --custom` for folders. Batched backfills to come.         | 3     |
| Extensions, grants, roles, comments and the like (hand-written custom migrations in Drizzle Kit) | 🟡     | Extensions are declared (`Extension.make`); the rest only via `SchemaObject.raw`.                                            | 3     |
| Expand/contract (zero-downtime, multi-deploy) migrations                                         | ❌     | Drizzle Kit has none. Declared transitions with dual-write sync and batched backfill.                                        | 3     |
| Online-safe DDL (`lock_timeout`, concurrent indexes, `NOT VALID` constraints)                    | ❌     | Drizzle v1 removed `.concurrently()` from indexes. Ours plans safe DDL by default and flags locking steps.                   | 3     |
| `pull` (introspect an existing DB to TypeScript)                                                 | ❌     | Large job per dialect; key for adoption. Taking over a drizzle-kit folder (`baseline: true`) works without it.               | 4     |
| `check` (non-commutative migrations across branches)                                             | 🟡     | `effect-orm check` / `Generate.check`: missing migrations and migrations generated from a stale snapshot.                    | 4     |
| `export` (print full DDL)                                                                        | 🟡     | `plan` against an empty state gives the DDL; needs a CLI.                                                                    | 4     |
| `up` (upgrade file formats)                                                                      | ❌     | Only needed once we have files.                                                                                              | 4     |
| CLI and config file (`drizzle.config.ts`)                                                        | 🟡     | `effect-orm` with `effect-orm.config.ts`: generate, check, baseline, verify, plan, apply.                                    | 4     |
| Studio                                                                                           | ❌     | Out of scope (section 5).                                                                                                    | —     |
| Views, functions, triggers, types in migrations                                                  | ↔      | We already cover more than Drizzle Kit here.                                                                                 | —     |

### 2.6 Ecosystem

| Drizzle                                                                                                | Status | Notes                                                                                                                                                                                | Phase |
| ------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| Validators (`drizzle-orm/zod`, valibot, typebox, arktype, effect-schema)                               | ↔      | Every table already _is_ Effect Schemas (`selectSchema`, `insertSchema`, `updateSchema`). Add `refine`/override options and Standard Schema export so zod-style users are not stuck. | 7     |
| `drizzle-seed` (deterministic seeding, generators, refinements)                                        | ❌     | Build on `Schema` arbitraries and `FastCheck`, seeded.                                                                                                                               | 7     |
| Relational queries v2 (`defineRelations`, `with`, object `where`, `through`, `extras`, nested `limit`) | ⏸      | Deliberately deferred. Design in Phase 8.                                                                                                                                            | 8     |
| Neon / Supabase RLS helpers                                                                            | ❌     |                                                                                                                                                                                      | 7     |
| MCP server, agent skills                                                                               | ❌     | Low priority.                                                                                                                                                                        | 9     |
| Documentation site with per-dialect pages                                                              | ❌     |                                                                                                                                                                                      | 9     |

## 3. Where we deliberately differ from Drizzle

These are choices, not gaps. Each one should be stated in the docs so a Drizzle user knows what to expect.

1. **Queries are Effects.** No `.execute()` and no promises: you `yield*` a query, and retry, timeout, race and trace it like any effect. Drizzle v1 can run _on_ `@effect/sql-pg`, but its queries are still promise-shaped; ours compose natively.
2. **Typed errors per query.** `SqlError | EncodeError | DecodeError` in the error channel, narrowed per operation (an insert without `returning` cannot fail to decode). Drizzle throws one `DrizzleQueryError`.
3. **Codecs, not type annotations.** A column is a `Schema` codec, so `$type<T>()` is replaced by a real decoder, and bad rows fail loudly instead of lying about their type.
4. **NOT NULL by default.** The reverse of Drizzle. `.nullable()` opts in.
5. **No accidental full-table writes.** `update().set()` and `deleteFrom()` need `.where(...)` or `.all()` before they run.
6. **Immutable builders.** Every method returns a new builder, so there is no `$dynamic()` mode and partial queries are safe to share.
7. **Declared databases and multi-database clients.** Drizzle's schema is "whatever you import"; ours is `Database.make`, and the type system routes and checks queries per database.
8. **Automatic read-your-writes.** Reads go to replicas by default, and a request that has written to a table reads that table from the primary (or, on Postgres, from a replica that has caught up). Drizzle makes you choose `db` or `db.$replica` at each call site and remember it after writes.
9. **State-table migrations as the default.** `Migrator.apply` reconciles the database against its declaration, covering views, functions, triggers and types, with dependency-aware recreation. Generated files are an optional review step layered on the same engine, not the source of truth.
10. **No hand-written migrations.** Extensions and similar objects are declared, data migrations and batched backfills are steps in the plan, and expand/contract changes are declared transitions the migrator carries through expand, deploy and contract. In Drizzle Kit each of these is a custom SQL file you write and sequence yourself.
11. **Foreign keys are the relations.** There is no `defineRelations`: `Relation.one/many/through` read the join off a `.references(...)` column, are named where they are loaded, and load batched (one query per level) onto rows from any query or repository. A relational `findMany({ with })` API, if it comes, is a layer on top (Phase 8).
12. **Effect services over global config.** Logger, cache, tracing and the connection come from layers, not a `drizzle({ ... })` options bag.

## 4. Phases

Phases are ordered by what unblocks real use. Within a phase, items are in priority order. Each phase ends with a release (`0.x`) and updated docs. Rough sizes: S (days), M (one to two weeks), L (several weeks).

### Phase 1: Complete the SQL builder (the core of the library)

Goal: anything you can write in Drizzle's `select`/`insert`/`update`/`delete` builders you can write here, with the same or better type safety.

1. **Real Postgres test suite** (S). Run the Postgres tests against a real server (`@effect/sql-pg`, testcontainers or a CI service) as well as PGlite, so dialect gaps show up early.
2. **Service-first client** (M). Replace `Client.make(Client.connect(db, { primary, replicas }))` and the hand-written `Context.Service` wrapper with a client service declared over its databases and connected by a layer:

   ```ts
   class Db extends Client.Service<Db>()("app/Db", [app, analytics]) {}

   const DbLive = Db.layer({
     app: {
       primary: PgClient.layer(primaryUrl),
       replicas: [PgClient.layer(r1), PgClient.layer(r2)],
     },
     analytics: PgClient.layer(analyticsUrl), // primary only
   });
   // Db.layerFromEnv: use the SqlClient already in the environment

   const program = Effect.gen(function* () {
     const db = yield* Db;
     yield* db.select().from(users); // a replica
     yield* db.insert(orders).values(order);
     yield* db.select().from(orders); // the primary: this request just wrote to orders
     yield* db.select().from(products); // still a replica: nothing touched products
     yield* db.select().from(users).primary(); // manual override for one query
     yield* db.app.transaction(effect); // per database (was db.databases.app)
   });
   ```

   The layer's config is keyed by database name and type-checked against the declared databases. Done early, before the API has users.

   **Automatic read-your-writes** replaces `Client.readFromPrimary` (decided 2026-12-05). Reads go to replicas by default. Once a request writes to a table, that request's later reads of the same table go to the primary, so code never has to remember to opt out after a write. `.primary()` on a query (and `Db.primary(effect)` for a block) remains as a manual override. The pieces:

   - **Request scope.** Writes are tracked in a `Scope`-bound service that `Db.layer` creates per request by default (an `HttpRouter` middleware, or `Db.request(effect)` for anything else). Child fibers share their parent's request, so a write in a forked fiber counts.
   - **Granularity.** Per table to start (the client already knows which tables a write touches). Transactions already run on the primary.
   - **Catching up (Postgres, Phase 5).** Record the primary's WAL position after each write (`pg_current_wal_lsn()`), and send a read back to a replica once that replica's `pg_last_wal_replay_lsn()` has passed it, instead of pinning the request to the primary for its lifetime.
   - **Across requests (later).** Optionally carry the last write position to the next request (a cookie or header), so a redirect after a POST also sees its own write.

   **Done (#41)**, except the Postgres catch-up and across-requests pieces. `Db.layer` also provides `SqlClient.SqlClient` for the first (default) database, so `effect/sql` transactions from the environment cover builder queries on it. The request scope is opt-in: `Client.middleware` (`Db.middleware`) for an `HttpRouter` app, `Client.request` (`Db.request`) elsewhere; outside a request, writes are not tracked. `Client.make` / `Client.connect` stay as the value-level API, and `db.databases.<name>` stays as a deprecated alias of `db.<name>`.

3. **Operators** (S). Done (`isDistinctFrom`, `coalesce`, `nullif`, `caseWhen`/`caseOf`, `cast`, `greatest`/`least`, distinct aggregates, `NULLS FIRST/LAST`: #86). Full SQL coverage is tracked in #86. `ilike`, `notLike`, `notIlike`, `notInArray`, `notBetween`, `isDistinctFrom`, Postgres array operators, `coalesce`, `case`/`when`, `cast`. `avgDistinct`, `sumDistinct`. Types follow the existing operand rules.
4. **`sql` template completion** (S). Done. `sql.raw`, `sql.identifier`, `sql.join`, `sql.empty`, `.mapWith(schema)` alias of `.as`.
5. **Subqueries** (L). Done; correlation is declared with `.correlate(...tables)`. `query.as("sq")` usable in `from` and joins with its own scope name; scalar subqueries as expressions (`Expr<T | null>`); `inArray(col, subquery)`, `exists`, `notExists`. Correlated subqueries must type-check against the outer scope.
6. **More joins** (M). Done: lateral joins, `crossJoin`, and `rightJoin`/`fullJoin` with nullability on the right sides (#86).
7. **Nested selections** (M). `{ author: { id: users.id, name: users.name } }`, with the whole object nullable on outer joins, decoded by a nested Schema.
8. **CTEs** (M). `$with("name").as(query)` and `db.with(cte).select()...`; data-modifying CTEs (`insert/update/delete ... returning`); `withRecursive` with a typed recursive term.
9. **Set operations** (M). Done. `union`, `unionAll`, `intersect`, `intersectAll`, `except`, `exceptAll`, as functions and methods, with a selection-shape check.
10. **Row locking** (S). Done. `.for("update" | "no key update" | "share" | "key share", { noWait, skipLocked, of })`. Locking reads always go to the primary.
11. **Writes** (M). Done: `insert().select(query)`, `update().from(...)`, `delete().using(...)` (Postgres) (#86). To do: `limit`/`orderBy` on update/delete where the dialect allows; `onConflict` with `where` on target and set (done).
12. **Distinct on, `$count`** (S). `selectDistinctOn([cols])` (Postgres, done); `db.$count(table, where?)` that is also usable as a subquery.
13. **Public generic types** (S). Exported `SelectQuery.Any`-style types so users can write `withPagination(query)` helpers; a standalone builder for compiling SQL without a client.

Exit criteria: Drizzle's select, joins, set operations, CTE and insert/update/delete docs pages each have a test file here mirroring their examples.

### Phase 2: Complete schema declaration

Goal: any Drizzle schema can be ported, and the migrator manages everything it declares.

1. **Table-level constraints** (M). A third argument to `Table.make` (or a `.constraints(t => ...)` method) for composite primary keys, composite and named unique constraints (`nullsNotDistinct`), composite and named foreign keys with `onDelete`/`onUpdate`, and check constraints. Single-column `references` gains `{ onDelete, onUpdate }`.
2. **Identity and generated columns** (M). `generatedAlwaysAsIdentity`/`generatedByDefaultAsIdentity` (Postgres), `generatedAlwaysAs(sql, { mode: "stored" | "virtual" })`. Generated columns drop out of `Insert`/`Update` types.
3. **Column type catalogue** (M). Postgres: smallint, serial family, numeric/decimal (`BigDecimal` codec), bigint as `bigint`, real, bytea (`Uint8Array`), char, json, date, time, interval (`Duration`), inet/cidr/macaddr, point/line, `vector` (pgvector). Arrays via `.array()` with nested dimensions. SQLite: blob, numeric, date-as-text mode. Each with a sensible Effect codec (`DateTime`, `BigDecimal`, `Duration`).
4. **Defaults and update hooks** (S). `defaultNow()`, `defaultRandom()`, `onUpdate(fn)` applied on every `update` that does not set the column.
5. **Postgres schemas** (M). `Schema.make("auth")` namespaces for tables, views, types, functions and sequences, tracked by the migrator.
6. **Sequences and materialized views** (M). First-class `Sequence.make` and `View.materialized(...)` with `refresh({ concurrently })`; `View.existing()` for views the migrator should not manage.
7. **Index options** (S). Expression indexes, `using` (btree, gin, gist, hnsw...), operator classes, `with`, column ordering and nulls ordering.
8. **Casing** (S). `Table.make` option or helper for snake_case SQL names, so `named(...)` is rarely needed.
9. **Comments and SQLite table options** (S). `comment(...)` on tables and columns; `strict` and `withoutRowid` for SQLite.

Exit criteria: Drizzle's column types, indexes and constraints, sequences, views, schemas and generated columns pages all have equivalents, each covered by a migrator test that creates, alters and drops it.

### Phase 3: Migrations you never hand-write (headline differentiator)

Goal: anything that today means a hand-written SQL file is declared instead, planned by the migrator and tracked in the state table. In Drizzle Kit, and most ORMs, three kinds of change still need hand-written SQL: extensions and other objects the schema DSL doesn't model, data migrations, and zero-downtime changes that span several deploys (expand/contract). This phase makes all three declarative.

This phase builds on the engine that already exists (state table, dependency graph, `plan`) and on Phase 2's constraints. Design work can start alongside Phase 1. Postgres comes first. SQLite gets the extensions, data migrations, backfills and trigger-based transitions, but most of the online-safety work doesn't apply to it.

**Design anchor: a version chain, borrowed from `@effect/platform-browser`'s IndexedDB modules**

`IndexedDbVersion` and `IndexedDbDatabase` (effect 4.2) model migrations in a way that suits Phase 3 well:

- A version is a typed set of tables (`IndexedDbVersion.make(...tables)`).
- A database is a chain: `IndexedDbDatabase.make(v1, init).add(v2, (from, to) => migrate)`. The version number is the step's position in the chain, and opening a database runs only the steps after its stored version.
- Each step's migration gets **two query builders**: `from`, typed against the previous version, and `to`, typed against the new one. Both run in the upgrade transaction, so moving data from the old shape to the new one is ordinary typed code.
- Error types accumulate along the chain. The schema value is itself an `Effect` that yields the query builder for the latest version, and `.layer(name)` provides it as a service.
- `rebuild` deletes and reopens the database and replays the chain, which is handy in development.

We keep what IndexedDB lacks, a declarative diff: DDL between two versions is still planned automatically, and nobody calls `createObjectStore` by hand. What we borrow is the chain, for the changes a diff can't infer: data movement, renames and transitions. A `Database` stays a single declaration until it needs one. Then `.add(next, step)` appends a version:

```ts
const v1 = Database.make("app", { users }); // users.name
const app = v1.add({ users: usersV2 }, (from, to) =>
  // users.name split into firstName / lastName
  Backfill.make(to.users, {
    set: { firstName: splitFirst(from.users.name), lastName: splitLast(from.users.name) },
  }),
);
```

- **Typed on both sides.** `from` and `to` are clients typed against the two versions, the same way `IndexedDbDatabase` hands a migration two `Transaction`s. During an expand/contract window, both shapes physically exist, so `from` and `to` are both real.
- **The chain is the history.** The state table records the step index next to the snapshot, so a database only runs the steps it is missing, as IndexedDB does with `oldVersion`. Steps without data movement need no `.add`: editing the latest declaration and letting the diff do the work stays the default.
- **Squash old steps.** Once every database has passed a step (`Migrator.status` knows), it can be folded into the base declaration, so the chain stays short. This also answers open question 6: transitions and renames live in a chain step, not as permanent hints on columns.
- **`rebuild` for development and tests.** `Migrator.rebuild(db)` drops everything and replays the chain from scratch, so the chain is tested every time the test suite runs.

**3a. Declarative objects instead of custom migrations**

1. **Extensions** (S, done for Postgres). `Extensions.pgTrgm.with({ schema, version })` (typed values for well-known extensions, #80; `Extension.make(name, { requires })` for others) is created before anything that uses it and upgraded with `ALTER EXTENSION ... UPDATE`. Column types that come from extensions, such as `vector(1536)`, `citext`, PostGIS `geometry` and `hstore`, depend on their extension automatically, so you can't forget it, and `Database.make` fails to type check when a table needs an extension its database doesn't declare (#74). On SQLite, extensions are typed values too (`Fts5.extension`, `SqliteVec.extension`, `Sqlean.extension`...), with their functions on the module (`Fts5.match`, `SqliteVec.knn`): declared and type checked like Postgres ones, loaded into each connection by the layer and the migrator, with their virtual tables as schema objects (docs/sqlite-extensions.md).
2. **Other objects people hand-write** (M). Roles and grants, default privileges, comments, collations, publications for logical replication, event triggers, and database-level settings (`ALTER DATABASE ... SET`). Each is a `SchemaObject` with create, alter and drop, plus dependencies. The test is that common setup scripts (Supabase and Neon starters, pgvector and PostGIS guides) need no raw SQL.
3. **Better raw objects** (S). `SchemaObject.raw` gains `dependsOn`, an optional `alter`, and a fingerprint of its SQL. A changed raw object is then replaced instead of silently ignored, and it is ordered correctly against everything else.

**3b. Data migrations as first-class steps**

4. **Data migrations as chain steps** (M, done: `Database.add`, run by `Migrator.apply` and recorded in `_effect_orm_steps`; folders refuse chains). A data migration is the step function of `.add(next, (from, to) => ...)`, so it runs exactly once per database and is recorded in the state table with its result. The planner puts it between the expand DDL and the contract DDL of its step: for example, after a column is added and before that column becomes `NOT NULL`. `from` and `to` are clients typed against the old and new versions, and its errors are typed and accumulate along the chain, as in `IndexedDbDatabase`. When it shares a transaction with its schema step, a failure rolls both back.
5. **Batched backfills** (M). `Backfill.make(users, { set: { displayName: sql`...` }, where: isNull(users.displayName), batchSize: 1000, schedule })` runs in key-ordered batches, each in its own transaction, instead of one long transaction that locks the table. It resumes from the last key recorded in the state table, is throttled by an Effect `Schedule`, and reports progress through spans and logs. Because `where` only selects rows that haven't been filled, rerunning it is safe.
6. **Testing data migrations** (S). `Migrator.test` sets up a database at the previous snapshot, seeds it (with Phase 7's seeding), runs the plan and lets you assert on the rows.

**3c. Expand/contract made easy**

7. **Declared transitions** (L). A transition is a chain step that says how the new version relates to the old one, for example `.add(next, { rename: { "users.name": "users.fullName" }, strategy: "expand-contract" })`, or a step with `forward` and `backward` functions over `from` and `to` for a type change. The planner splits any change that would break running code into phases:
   - **Expand:** add the new column or table without its final constraints, keep the old and new shapes in sync on every write, backfill existing rows in batches (3b), and add constraints as `NOT VALID`, then `VALIDATE`.
   - **Deploy:** release the app version that uses the new shape.
   - **Contract:** remove the sync, drop the old shape, and apply the final `NOT NULL` and constraints.

   The state table records transitions that are in flight. `Migrator.status` lists them. `Migrator.apply(db, { phase: "expand" })` and `{ phase: "contract" }` (CLI: `expand` and `contract`) move them on. Until you contract, you can cheaply undo an expand, and contracting always takes an explicit step.

8. **Keeping both shapes in sync** (M). There are two strategies. Generated triggers, built on the existing `Trigger` support, cover every writer and are the default. Client-side sync uses the fact that the `Client` knows about the transition from the declaration, so during the window it writes both shapes itself. That needs no triggers, but it only covers writes that go through this library.
9. **Versioned read paths** (M, stretch). Optionally expose the old and new shapes as views in versioned schemas, as pgroll and Reshape do, so old and new app versions can run against one database at the same time. A client picks its version with `Client.connect(app, { schemaVersion })`.
10. **Recipes** (M). Each of these is a documented, tested transition: rename a column, rename a table, change a column's type, split a column, merge columns, make an existing column `NOT NULL`, add a foreign key or unique constraint to a large table, and move a column to another table.
11. **Online-safe DDL by default** (M). The planner knows which statements take heavy locks or rewrite a table. It sets `lock_timeout` and retries on a `Schedule`. It uses `CREATE INDEX CONCURRENTLY` outside the transaction, and tracks it so a failed build is cleaned up. It adds constraints as `NOT VALID`, then `VALIDATE CONSTRAINT`. `Migrator.plan` flags any step that would lock or rewrite a table, and CI fails on it unless the step is acknowledged.

Exit criteria:

- A column on a busy Postgres table is renamed with zero downtime using only declarations and two commands (`expand`, `contract`). A test runs writers of the old and new shapes concurrently across the whole window.
- Enabling pgvector and adding a vector column needs no raw SQL.
- A backfill over a million rows resumes correctly after being killed halfway through.

### Phase 4: Migration workflow and CLI (Drizzle Kit parity)

Goal: teams that review migrations as files, and teams with existing databases, can adopt the library. Everything from Phase 3 (extensions, data migrations, transitions) shows up in generated files and the CLI too.

1. **CLI** (M). The `effect-orm` bin in the core package, on `effect/cli`, with a config module (`effect-orm.config.ts`) that names the databases and their connections. Done: `generate [--custom]`, `check`, `baseline`, `verify`, `plan` (≈ `push --explain`), `apply` (≈ `push`). To come: `expand`, `contract`, `status`, `history`, `export`, `migrate`.
2. **Generated migration files** (L). `generate` writes `migrations/<database>/<timestamp>_<name>/migration.sql` plus `snapshot.json` using the existing renderers. Expand/contract transitions become paired folders, and data migrations are referenced by name. `migrate` applies them in order and records them in the same state table, so applying files and applying declarations are two front ends to one history. A first version exists: `MigrationFiles` in core (`effect-orm generate`, and `Generate` in `@thomasfosterau/effect-orm-alchemy`) writes this layout (one folder per deploy) for Alchemy's database resources, which record it in Alchemy's own history table rather than ours.
3. **Escape hatch** (S). `generate --custom` writes an empty SQL file for whatever Phase 3 doesn't model yet. `Generate.custom` does this for Alchemy folders. Each use is a sign that a declarative object is missing.
4. **Introspection: `pull`** (L, per dialect). Read `information_schema`/`pg_catalog`/`sqlite_master` into snapshots, then print TypeScript `Table.make`/`View.make`/`Type.enum`/`Extension.make` declarations. Also `baseline`: mark an existing database as matching its declaration without running anything. Done for drizzle-kit folders and the state table: `EffectOrm.Schema({ baseline: true })` and `Generate.baseline` check the declaration against drizzle-kit's replayed snapshots, and `Migrator.baseline` records it; checking against the live database waits on `pull`.
5. **`check`** (M). Detect migration folders from different branches that touch the same objects, and conflicting snapshots.
6. **Drift detection** (S). `verify`: compare the live database (via introspection) to the recorded state and report drift. Drizzle Kit's `check` does not look at the database; this is a chance to do better. A first version exists for Postgres: `Catalog.verify`. `Generate.check` covers the file side (item 5).
7. **Concurrency on SQLite** (S). `BEGIN IMMEDIATE` for the migrator, as noted in the README.

Exit criteria: a project can go `pull` → edit schema → `generate` → review SQL → `migrate` in CI, and also run `apply` locally, without the two diverging.

### Phase 5: Runtime features

Goal: production concerns that Drizzle covers through its driver layer.

1. **Transaction options** (S). `transaction(effect, { isolationLevel, accessMode, deferrable })`, per dialect, with typed options. Done (#46).
2. **Prepared queries and placeholders** (M). `Placeholder.make("id", schema)` in expressions; `query.prepare()` returns `(params) => Effect`, compiling SQL and codecs once. Server-side prepared statements where the driver supports them.
3. **Request batching** (M). `SqlResolver`-backed lookups so concurrent `findById`-style queries in one fiber tree become one `IN (...)` query. This is an Effect-native answer to N+1 that Drizzle does not have. ✅ `Resolver.findById`, `findBy` and `grouped` (#47).
4. **Batch and bulk** (M). `db.batch([...])` as one transaction and, where possible, one round trip (done, #46); `bulkInsert` with chunking; Postgres `bulkUpdate` via `unnest`.
5. **Replica policies** (M). Lag-aware selection (`routing: Replicas.lagAware({ maxLag: "1 second" })`), health checks and ejection, and LSN-based catch-up for automatic read-your-writes (Phase 1, item 2): a request that wrote goes back to a replica once that replica has replayed past its write.
6. **Caching and reactive queries** (M). Opt-in per-query caching via Effect `Cache`, with invalidation on writes to the same tables (the client already knows which tables a write touches). Use effect's `Reactivity` service for the invalidation keys, as the IndexedDB query builder does (`reactive`, `invalidate`), so `query.reactive()` can return a `Stream` that re-runs when a write in the same process touches its tables. _Reactive part done (#40): writes invalidate `Reactivity` keys and selects have `.reactive()`; caching still open._
7. **Logging and error hygiene** (S). Query logging through Effect `Logger` at debug level; parameters redacted from errors and spans by default with an opt-in; SQL comments/tags via `.comment()` that also land on the span.
8. **Performance pass** (M). Benchmarks against Drizzle on the same driver; precompiled decoders per query shape if decoding shows up in profiles.

### Phase 6: More dialects and drivers

Goal: cover Drizzle's dialect list, starting with the ones people use most.

1. **MySQL** (L). `@thomasfosterau/effect-orm-mysql` on `@effect/sql-mysql2`: dialect quoting and placeholders, column catalogue (inline enums, unsigned ints, `datetime` modes), `onDuplicateKeyUpdate`, `$returningId` (MySQL has no `RETURNING`), and a migrator that accepts non-transactional DDL (state recorded per statement, resumable).
2. **SQLite drivers** (M). libSQL/Turso, Bun SQLite, Cloudflare D1 and Durable Objects, Expo, wherever an `effect/sql` client exists or is small to write. D1's batch-only transactions need a design note.
3. **Postgres drivers** (S). Document and test `@effect/sql-pg`, Neon serverless, and PGlite as first-class targets.
4. **MSSQL** (L). `@thomasfosterau/effect-orm-mssql` on `@effect/sql-mssql`: `OUTPUT` for returning, `TOP`/`OFFSET FETCH`, identity columns.
5. **CockroachDB** (M). Postgres dialect plus a migrator that respects Cockroach's online schema change rules.
6. **Driver contract tests** (M). One shared suite every dialect package runs, so behaviour (nullability, codecs, errors) is identical across drivers.

### Phase 7: Ecosystem

1. **Schema derivation options** (S). `insertSchema(table, { refine: { email: Schema.pattern(...) } })`, omit/pick helpers, and Standard Schema interop for libraries that expect it.
2. **Seeding** (M). `@thomasfosterau/effect-orm-seed`: deterministic data from column codecs via `Schema` arbitraries and a seeded `FastCheck`, respecting foreign keys, uniques and enums, with per-column refinements, `count` and weighted values. Plus `reset(database)`.
3. **Row-level security** (M). `Policy.make`, `Role.make`, `Table.withRls`, managed by the migrator; Supabase and Neon helper modules.
4. **Testing helpers** (S). A layer that gives each test a fresh database or a rolled-back transaction.

### Phase 8: Relational query API (deliberately deferred)

The prototype chose the SQL builder over `findMany({ with })`. This phase is planned last and should only start once Phases 1 and 2 are done, because it is easiest to build on subqueries, lateral joins and JSON aggregation.

1. **Decide whether to build it** (S). Done in #78: relations are read off foreign keys (option A), class tables (option C) may come later as an optional way to declare tables. The options considered were Drizzle RQB v2 parity (`defineRelations`, object `where`, `with`, `through`, `extras`, nested `limit`/`orderBy`), or a smaller Effect-native take (typed `include` helpers built on lateral joins + JSON aggregation, decoded by nested Schemas), or `SqlResolver`-based loaders (one query per relation level, batched).
2. **Relations declaration** (M). Done: `Relation.one/many/through` over foreign keys, `Relation.on` for joins, `Relation.load` (batched loaders, nested with `.with`). Loads check at the type level that targets are in the client's databases.
3. **Query layer** (L). Done: `Relation.json`, nested results in one query (correlated subqueries building JSON; inner tables aliased, so self-references nest). Possible later: lateral joins instead of correlated subqueries. One query per call using lateral joins and `json_agg` (Postgres) / `json_group_array` (SQLite), decoded through Schemas; filters reuse the builder's expressions rather than a second filter language where possible.

### Phase 9: Polish and long tail

- Documentation site with dialect-specific pages, a Drizzle migration guide, and the deliberate differences from section 3.
- SingleStore dialect, if there is demand.
- Gel is not on Drizzle v1's dialect list; skip unless that changes.
- Editor and agent tooling (MCP server, skills) if the project gains users.

## 5. Out of scope

- **A Studio / GUI.** Drizzle Studio is a separate product. Integrating with an existing database GUI via introspection output is enough.
- **Our own database drivers.** We sit on `effect/sql` clients. Where a driver is missing, contribute it to the Effect ecosystem instead.
- **Promise-based API.** A `runPromise` wrapper is a user concern; the library stays Effect-first.

## 6. Open questions

1. **Replica default and client API (decided 2026-12-05).** Reads go to replicas by default, unlike Drizzle v1, which reads from the primary unless you use `db.$replica`. The client becomes service-first (Phase 1, item 2). Replicas use automatic read-your-writes per request, with `.primary()` as the manual override (Phase 1, item 2).
2. **Files vs state as the source of truth.** If teams use generated files (Phase 4), is the state table's snapshot or the latest `snapshot.json` authoritative for the next diff? Proposal: the state table for `apply`, the files for `generate`, and `verify` to catch drift between them.
3. **Constraint API shape.** A third argument to `Table.make` (Drizzle style), or chained table methods. The former is familiar; the latter keeps the column record clean.
4. **Relational API.** Build Drizzle-compatible RQB v2, an Effect-native `include`, or neither (Phase 8).
5. **Package layout per dialect.** Keep one package per dialect (`@thomasfosterau/effect-orm-pg`) with drivers as peer dependencies, or split driver adapters out (`@thomasfosterau/effect-orm-pg-neon`)?
6. **Transition API (proposed answer).** Transitions and renames live in version-chain steps (`Database.add`, after `@effect/platform-browser`'s `IndexedDbDatabase`), not as permanent hints on columns, and steps that every database has passed get squashed. Still open: whether simple renames should also accept a lighter `renamedFrom` hint.
7. **Sync default during a transition.** Triggers cover every writer but add DDL and write cost. Client-side dual writes are invisible to other writers. Proposal: triggers by default, client-side as an opt-in for databases only this library writes to.
