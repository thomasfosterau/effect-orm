# @thomasfosterau/effect-orm

## 0.3.0

### Minor Changes

- cd84ca3: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.
- aa83ff8: `MigrationFiles.applyFolder(out)` runs a migration folder against a fresh database, for test databases. effect-orm-pg's new `Testing` module runs a test in a transaction that always rolls back (`rolledBack`, retrying connect failures), checks a failing write inside a savepoint (`attempt`), and tells a connect failure from a test's own error (`isRetryableConnectFailure`).
- 389a9c5: Postgres sequences and identity columns: `Pg.Sequence.make` (and `PgSchema.sequence`), migrated in place; `Sequence.nextvalDefault(seq)` for column defaults, and `defaultSql(sql, { dependsOn })` for any default that needs a schema object; `Postgres.nextval`, `currval`, `setval` and `lastval`; `.identity({ always, start, increment, ... })` for `GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, which the migrator adds, drops and alters in place (it used to refuse identity changes). Drizzle Kit comparisons now tell `ALWAYS` from `BY DEFAULT`.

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
