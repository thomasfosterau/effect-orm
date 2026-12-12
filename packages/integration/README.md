# @thomasfosterau/effect-orm-integration

Integration tests that run one suite against every database the ORM supports,
the way Drizzle runs `pg-common.ts` against each Postgres driver and Prisma
runs its functional tests over a provider matrix.

| Harness    | Database                                 | Driver                    | Isolation         |
| ---------- | ---------------------------------------- | ------------------------- | ----------------- |
| `sqlite`   | `node:sqlite`, in memory                 | `@effect/sql-sqlite-node` | a database a test |
| `pglite`   | PGlite (Postgres in WASM)                | `@effect/sql-pglite`      | a schema a test   |
| `postgres` | a real Postgres server at `POSTGRES_URL` | `@effect/sql-pg`          | a schema a test   |

PGlite instances take over a second to boot, so the `pglite` harness keeps a
few per test file and gives each test a fresh schema on a free one (a test
that opens several databases, such as replicas, gets an instance for each).

The `postgres` harness is skipped when `POSTGRES_URL` is unset. CI runs
SQLite, PGlite and the unit tests once (with coverage), and only the
real-server files against Postgres 14, 17 and PostGIS service containers.

```sh
vp test                                # SQLite and PGlite
POSTGRES_URL=postgres://postgres:postgres@localhost:5432/postgres vp test
vp test packages/integration -t "joins"    # one area
```

## Layout

- `test/harness.ts`: the harnesses, and `run` / `test` helpers. A harness gives
  a fresh database, the dialect's column constructors (behind one `Columns`
  interface), its migrator and its dialect.
- `test/schema.ts`: the shared schema (users, posts, comments, a table of every
  column type, a table of every kind of default, JSON documents), built from a
  harness's columns, and the seed data.
- `test/suites/*.ts`: one function of a harness per area.
- `test/{sqlite,pglite,postgres}.test.ts`: run every suite against one harness.
- `test/types.test.ts`: type-level tests, checked by `vp check`.
- `test/bugs.ts` and [`BUGS.md`](BUGS.md): bugs the suites found (all fixed),
  and how a new one is marked to run as an expected failure until it is fixed.

## Coverage

| Area           | Suite             | What it checks                                                                                                                                                                                                      |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Insert         | `crud.ts`         | single and multi-row, `returning` (whole and partial), every kind of default, `DEFAULT VALUES`, explicit keys, 500-row batches, metacharacters                                                                      |
| Upsert         | `crud.ts`         | `onConflictDoNothing` (with and without target), `onConflictDoUpdate` with `excluded()`, constants and expressions                                                                                                  |
| Update, delete | `crud.ts`         | values, expressions, NULLs, encoding, `.all()`, chained `where`, `returning`, no match                                                                                                                              |
| Select         | `select.ts`       | whole rows, partial and nested selections, raw `sql`, `selectDistinct`, immutability, `first` / `one`                                                                                                               |
| Filters        | `select.ts`       | `eq ne gt gte lt lte`, column-to-column, `like`, `inArray` (and empty), `between`, null checks, three-valued logic, `and / or / not`, injection                                                                     |
| Ordering       | `select.ts`       | multi-column asc/desc, expressions, `limit`, `offset`, offset without limit                                                                                                                                         |
| Joins          | `joins.ts`        | inner, left (nullable sides, nested nulls, anti-join), self joins via `Table.alias`, three-way joins, compound conditions, name clashes                                                                             |
| Aggregates     | `aggregates.ts`   | `count`, `countDistinct`, `sum`, `avg`, `min`, `max` over ints, reals, strings, timestamps, empty sets; `groupBy`, `having`, large sums                                                                             |
| Type mapping   | `types.ts`        | integer edges, reals, text (100k chars, unicode), booleans, timestamps (ms, pre-epoch), literals, NULL everywhere, JSON round-trips                                                                                 |
| Transactions   | `transactions.ts` | commit, rollback on failure, statement error and defect, savepoints three deep, own-write reads, caught errors                                                                                                      |
| Errors         | `errors.ts`       | unique, primary key, foreign key and NOT NULL violations, `EncodeError`, `DecodeError` (with schema round trips), `NoSuchElementError`, syntax errors, recovery by tag                                              |
| Views, indexes | `views.ts`        | selecting, filtering, aggregating and joining views; nullable view columns; partial unique and expression indexes enforced                                                                                          |
| Client         | `client.ts`       | routing between databases, per-database transactions, replicas (round robin), `Client.primary`, dialect detection, runtime guards, `Client.Service` layers, read your writes                                        |
| Migrations     | `migrations.ts`   | create, no-op, dry-run plans, history, add/drop/alter columns with data, destructive guard, rollback of failed migrations, FKs, uniques, defaults, views, indexes, raw objects, several databases, state corruption |
| Postgres only  | `postgres.ts`     | enums, domains, functions, triggers, uuid, varchar, bigint, jsonb operators, case-sensitive `LIKE`, time zones, concurrent migrators                                                                                |
| SQLite only    | `sqlite.ts`       | storage formats, foreign keys, triggers, `LIKE`, table rebuilds keeping rows, FKs and triggers, `ForeignKeyError`                                                                                                   |
| Types          | `types.test.ts`   | row types across dialects, Postgres column types, operator and aggregate typing, upsert targets, views, transactions, derived schemas                                                                               |
