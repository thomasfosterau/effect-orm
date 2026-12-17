# @thomasfosterau/effect-orm

## 0.3.0

### Minor Changes

- fc5d19f: Comments: `comment(object, text)` on tables, views and every other schema object, and `.comment(text)` on columns. The Postgres migrator writes `COMMENT ON` after creating an object and changes or clears it in place; SQLite keeps no comments and leaves them out.
- ea3ce6b: Constraint options: `Constraint.exclude(...).on([expr, op], ...).where(...)` (Postgres `EXCLUDE`), `.deferrable({ initiallyDeferred })`, `.notValid()` with the migrator running `VALIDATE CONSTRAINT` once it is dropped, and SQLite's `.onConflict(resolution)` on primary keys and unique constraints. Dialect-only options are type errors on other tables.
- 25021d3: Index options: `Index.key(expr).collate(name)`, `include: [cols]` (`INCLUDE`), `nullsNotDistinct`, and `concurrently: true` with `Pg.Index.buildConcurrently(index)`, which builds the index with `CREATE INDEX CONCURRENTLY` ahead of the migration (the migration then creates it `IF NOT EXISTS`). `NULLS FIRST/LAST` in an index key is now refused on SQLite, which has no such syntax there.
- 05c7c19: Nested selections: `select({ author: { id: users.id, name: users.name } })` nests rows to any depth (fields keep their own nullability on outer joins). `db.count(table, where?)` and `countOf(table, where?)`, a count usable as a (correlated) expression.
- 01dcd9e: Postgres sequences and identity columns: `Pg.Sequence.make` (and `PgSchema.sequence`), migrated in place; `Sequence.nextvalDefault(seq)` for column defaults, and `defaultSql(sql, { dependsOn })` for any default that needs a schema object; `Postgres.nextval`, `currval`, `setval` and `lastval`; `.identity({ always, start, increment, ... })` for `GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, which the migrator adds, drops and alters in place (it used to refuse identity changes). Drizzle Kit comparisons now tell `ALWAYS` from `BY DEFAULT`.
- 01dcd9e: `MigrationFiles.applyFolder(out)` runs a migration folder against a fresh database, for test databases. effect-orm-pg's new `Testing` module runs a test in a transaction that always rolls back (`rolledBack`, retrying connect failures), checks a failing write inside a savepoint (`attempt`), and tells a connect failure from a test's own error (`isRetryableConnectFailure`).
- 01dcd9e: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.

### Patch Changes

- 030f576: Inlined number literals (column defaults, view and function bodies) render `NaN`, `Infinity` and `-Infinity` as `'NaN'::float8`, `'Infinity'::float8` and `'-Infinity'::float8` on Postgres, and the infinities as `9e999` and `-9e999` on SQLite, instead of bare identifiers the database rejects. SQLite has no NaN literal, so inlining NaN there throws.
- 8d92338: The portable `Column.timestamp()` decodes epoch milliseconds, `bigint`s and ISO text without first trying to read a `Date`, about four times faster on SQLite, and `Column.boolean()` reads `0`/`1` and `0n`/`1n` in one step. Both encode as before.
- 030f576: On Postgres, `update(...).from(...)` and `deleteFrom(...).using(...)` qualify the columns in `returning()` with their table, as they already do in SET and WHERE. A column name shared with a FROM or USING table (usually `id`) no longer fails with `column reference "id" is ambiguous`.
- bcbc21e: `Repository.update` of a missing row fails with `NoSuchElementError` straight away, without a second `SELECT`. It could return a row inserted between the two statements as if it had been updated.
- bcbc21e: Batched lookups (`Resolver`, `Repository.findById`, `Relation` loads) bind their keys as one parameter when they are strings or integers: `key = ANY($1)` on Postgres and `key IN (SELECT value FROM json_each(?))` on SQLite, so every batch is the same statement whatever its size. Other keys are listed in `IN (...)` chunks of at most 100 parameters, so batches of more than 100 keys no longer fail on D1. `through` relations fetch their linked rows the same way.
- 8d92338: Queries reuse their row decoder: a query built again for each run, with the same selection and outer joins, gets the plan and compiled decoder of the last one instead of compiling a new one, and `Table.selectSchema` returns one schema per table.
- 86b282c: Refuse text that could forge or escape SQL structure. Names, inlined literals and raw text (JSON path keys among them) containing a NUL character now throw when compiled, since compiled SQL marks its parameter slots with NUL. `PgHintPlan` throws on hint text containing `/*` or `*/` instead of stripping `*/` once (which `**//` survived), and `PgHintPlan.set` accepts only plain values (`64MB`, `off`, `0.5`), now written unquoted.

## 0.2.0

### Minor Changes

- 57a3c6a: Baselines understand drizzle-kit custom migrations (`generate --custom`): a folder whose SQL runs but whose snapshot records no change. What its `migration.sql` creates or changes (tables, columns, constraints, indexes, views, enums, schemas) is listed under `unchecked`, naming the folder, instead of failing the take-over as a difference. `DrizzleKit.reconstruct` returns them as `State.custom`, `DrizzleKit.touchedBy` reads a migration's SQL, and `SnapshotFile.sql` carries a folder's `migration.sql`.
- f957d22: Postgres `MERGE`: `db.mergeInto(table).using(source, on)` with `whenMatched`, `whenNotMatched` and `whenNotMatchedBySource` clauses (update, insert, delete or do nothing), each typed to the tables it may read, and `returning` with `Postgres.mergeAction()`. A MERGE on a SQLite or portable table is a type error.

## 0.1.0

### Minor Changes

- 60b18ac: Conflict clauses: on SQLite, `insert(...).or(action)` and `update(...).or(action)` render `INSERT OR REPLACE` / `INSERT OR IGNORE` / `UPDATE OR ...` (`abort`, `fail`, `ignore`, `replace`, `rollback`); on Postgres, an upsert's `target` may be `{ constraint: name }` (`ON CONFLICT ON CONSTRAINT`). Each is a type error on a table of the other dialect, or on a portable table.
- 91900be: First release: an Effect-native, Drizzle-style SQL builder on `effect/sql`, with declared databases, typed queries for Postgres and SQLite, relations, repositories, a declarative migrator, and Alchemy and PlanetScale integrations.
- 5fc7c05: Postgres grouping sets: `Postgres.rollup`, `Postgres.cube` and `Postgres.groupingSets` in `groupBy` (the tables they group by become nullable in the result, as their subtotal rows hold NULL), and `Postgres.grouping(...)`.
- ec0a685: Joins take `using("key", ...)` (`JOIN ... USING (...)`) or `natural()` (`NATURAL JOIN`) in place of an `on` predicate; `using` accepts only keys the joined table shares with a table before it.
- b873a64: CTEs: `query.as(name, { materialized })` renders `AS MATERIALIZED` / `AS NOT MATERIALIZED` on both dialects, and on Postgres a write's `returning(...).as(name)` is a data-modifying CTE, typed by its returned rows, that the query reading it (including `insert(...).select(query)`) puts in its `WITH`.
- 0ed6589: Postgres statistical aggregates (`stddev`, `variance` and their `Pop`/`Samp` forms, `corr`, `covarPop`, `covarSamp`, `regrSlope`, `regrIntercept`) and ordered-set aggregates (`percentileCont`, `percentileDisc`, `mode`) in `Pg.Postgres`; window frames take `exclude` (`EXCLUDE CURRENT ROW | GROUP | TIES | NO OTHERS`).
- a680187: `Query.recursive` takes Postgres `search` (`SEARCH DEPTH|BREADTH FIRST BY ... SET seq`) and `cycle` (`CYCLE ... SET mark USING path`) options; the columns they add are typed on the CTE, and the options are a type error on SQLite tables.
- 0a51de0: Row values: `row(a, b, ...)` compares with another row or a tuple of values (`gt(row(t.at, t.id), [at, id])`, tuple `inArray`), on both dialects. Postgres quantified comparisons: `Postgres.any(...)` and `Postgres.all(...)` over a one-field subquery or an array expression, as the right side of `eq`, `gt`...
- a34044c: Add `sqlColumn` and `sqlTable` Schema annotations for `Table.fromSchema` and `Table.fromModel`: `sqlColumn({ name, type })` renames a column or sets its SQL type, and `sqlTable({ naming: "snake_case" })` (or a function) names every column.
- 3d923f4: Add `Table.fromModel`: build a table from an `effect/schema` `Model.Class`. Fields the database generates become columns with defaults, insert-variant constructor defaults become app-side defaults, and the same per-field overrides as `Table.fromSchema` apply.
- 9401028: Add `Table.fromSchema` and `Column.fromSchema`: build a table from an Effect `Schema.Struct`, inferring each column's SQL type from the field's encoded side, with per-field overrides for keys, defaults, references and unsupported fields. Postgres adds uuid, timestamptz, bytea and jsonb rules; SQLite adds BLOB and json. Also fixes foreign-key columns being typed as optional on insert.
- 2bf5f31: Sources of rows given in the query: `Query.values(alias, columns, rows)` (a `VALUES` list typed by column builders, on both dialects), and on Postgres `Postgres.generateSeries(alias, start, stop, step?)` and `Postgres.unnest(alias, columns, arrays, { ordinality })`.
