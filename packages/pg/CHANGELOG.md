# @thomasfosterau/effect-orm-pg

## 0.3.0

### Minor Changes

- cd84ca3: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.
- 08d8278: More column types. Postgres: `interval` (as an `Interval`, or a `Duration` with `{ mode: "duration" }`), `time`, `timetz`, `localTimestamp`, `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `money` (`BigDecimal`), `bit`, `varbit`, `xml`, and the geometric types `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` (new `Interval` and `Geometric` modules). SQLite: `blob` (`Uint8Array`).
- 4f57152: Postgres arrays as values: `Postgres.array(...)` (`ARRAY[...]`), `Postgres.at` (subscripts) and `Postgres.slice`, and `arrayLength`, `cardinality`, `arrayPosition`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayRemove` and `arrayToString`, typed by the array's element type.
- 1b9a679: Postgres range and multirange types: `Column.int4range()`, `int8range`, `numrange`, `daterange`, `tsrange`, `tstzrange` and their multiranges decode to typed `Range<T>` values (`Range.make`, `Range.empty`), and `Postgres.rangeContains`, `rangeContainedBy`, `rangeOverlaps`, `rangeAdjacent`, `rangeBefore`, `rangeAfter`, `rangeUnion`, `rangeIntersection`, `rangeDifference`, `rangeLower`, `rangeUpper`, `rangeIsEmpty` (and the other bound flags), `rangeMerge` and `range(...)` are typed by the element type.
- 179f38e: `Pg.Session`: `set` / `show` / `reset` for configuration parameters (`SET [LOCAL]`), `setRole` / `resetRole`, `lockTable` (`LOCK TABLE ... IN <mode> MODE [NOWAIT]`), and advisory locks (`advisoryXactLock`, `tryAdvisoryXactLock`, `advisoryLock`, `tryAdvisoryLock`, `advisoryUnlock`, `advisoryUnlockAll`, each shared or exclusive).
- aa83ff8: `MigrationFiles.applyFolder(out)` runs a migration folder against a fresh database, for test databases. effect-orm-pg's new `Testing` module runs a test in a transaction that always rolls back (`rolledBack`, retrying connect failures), checks a failing write inside a savepoint (`attempt`), and tells a connect failure from a test's own error (`isRetryableConnectFailure`).
- 92e7802: Row-level security: `Table.rowLevelSecurity(table, { force })` and `Policy.make(name, table, { as, for, to, using, withCheck })`, with conditions typed to the table's own columns, migrated in place (`ALTER POLICY`, `ENABLE`/`FORCE ROW LEVEL SECURITY`). `Postgres.currentSetting`, `setConfig`, `currentUser` and `sessionUser`.
- 389a9c5: Postgres sequences and identity columns: `Pg.Sequence.make` (and `PgSchema.sequence`), migrated in place; `Sequence.nextvalDefault(seq)` for column defaults, and `defaultSql(sql, { dependsOn })` for any default that needs a schema object; `Postgres.nextval`, `currval`, `setval` and `lastval`; `.identity({ always, start, increment, ... })` for `GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, which the migrator adds, drops and alters in place (it used to refuse identity changes). Drizzle Kit comparisons now tell `ALWAYS` from `BY DEFAULT`.
- 0ee5dfd: `VersionTree` takes fact-scoped levels (`kind: "fact-scoped"`): each of the level's columns lives in a `${level}_${column}` fact table keyed `(id, version)`, the views LEFT JOIN them, and `VersionChain` writes a fact only at the versions that hold a value and reads its absence as `NULL`. A level's `refinable` hook puts `ON UPDATE CASCADE` on the `(id, type)` foreign keys of it and every level below it, so a node's `type` can move to a leaf further down its path.

### Patch Changes

- Updated dependencies [cd84ca3]
- Updated dependencies [aa83ff8]
- Updated dependencies [389a9c5]
  - @thomasfosterau/effect-orm@0.3.0

## 0.2.0

### Minor Changes

- 57a3c6a: Baselines understand drizzle-kit custom migrations (`generate --custom`): a folder whose SQL runs but whose snapshot records no change. What its `migration.sql` creates or changes (tables, columns, constraints, indexes, views, enums, schemas) is listed under `unchecked`, naming the folder, instead of failing the take-over as a difference. `DrizzleKit.reconstruct` returns them as `State.custom`, `DrizzleKit.touchedBy` reads a migration's SQL, and `SnapshotFile.sql` carries a folder's `migration.sql`.
- f957d22: Postgres `MERGE`: `db.mergeInto(table).using(source, on)` with `whenMatched`, `whenNotMatched` and `whenNotMatchedBySource` clauses (update, insert, delete or do nothing), each typed to the tables it may read, and `returning` with `Postgres.mergeAction()`. A MERGE on a SQLite or portable table is a type error.
- 927a50b: `Postgres.rowsFrom(alias, sources, { ordinality })` for `ROWS FROM (...)` over `generateSeries` and `unnest` sources, typed with nullable columns; and `Postgres.tableSample(table, method, percent, { repeatable })` for `TABLESAMPLE BERNOULLI | SYSTEM`, a Postgres table only.
- 4de5cdc: Add `VersionTree` and `VersionChain`: derive the tables and fail-closed views of an append-only versioned content tree (levels, keyed leaves, pointers, branch views), and create, append, restore, tombstone and read its versions.

### Patch Changes

- Updated dependencies [57a3c6a]
- Updated dependencies [f957d22]
  - @thomasfosterau/effect-orm@0.2.0

## 0.1.0

### Minor Changes

- 91900be: First release: an Effect-native, Drizzle-style SQL builder on `effect/sql`, with declared databases, typed queries for Postgres and SQLite, relations, repositories, a declarative migrator, and Alchemy and PlanetScale integrations.
- 5fc7c05: Postgres grouping sets: `Postgres.rollup`, `Postgres.cube` and `Postgres.groupingSets` in `groupBy` (the tables they group by become nullable in the result, as their subtotal rows hold NULL), and `Postgres.grouping(...)`.
- 14d2696: Postgres hypothetical-set aggregates in `Pg.Postgres`: `hypotheticalRank(value, x)`, `hypotheticalDenseRank`, `hypotheticalPercentRank` and `hypotheticalCumeDist` (`rank(value) WITHIN GROUP (ORDER BY x)`...), with `{ direction }` and `.filter(...)`.
- 0ed6589: Postgres statistical aggregates (`stddev`, `variance` and their `Pop`/`Samp` forms, `corr`, `covarPop`, `covarSamp`, `regrSlope`, `regrIntercept`) and ordered-set aggregates (`percentileCont`, `percentileDisc`, `mode`) in `Pg.Postgres`; window frames take `exclude` (`EXCLUDE CURRENT ROW | GROUP | TIES | NO OTHERS`).
- 0a51de0: Row values: `row(a, b, ...)` compares with another row or a tuple of values (`gt(row(t.at, t.id), [at, id])`, tuple `inArray`), on both dialects. Postgres quantified comparisons: `Postgres.any(...)` and `Postgres.all(...)` over a one-field subquery or an array expression, as the right side of `eq`, `gt`...
- a34044c: Add `sqlColumn` and `sqlTable` Schema annotations for `Table.fromSchema` and `Table.fromModel`: `sqlColumn({ name, type })` renames a column or sets its SQL type, and `sqlTable({ naming: "snake_case" })` (or a function) names every column.
- 3d923f4: Add `Table.fromModel`: build a table from an `effect/schema` `Model.Class`. Fields the database generates become columns with defaults, insert-variant constructor defaults become app-side defaults, and the same per-field overrides as `Table.fromSchema` apply.
- 9401028: Add `Table.fromSchema` and `Column.fromSchema`: build a table from an Effect `Schema.Struct`, inferring each column's SQL type from the field's encoded side, with per-field overrides for keys, defaults, references and unsupported fields. Postgres adds uuid, timestamptz, bytea and jsonb rules; SQLite adds BLOB and json. Also fixes foreign-key columns being typed as optional on insert.
- 2bf5f31: Sources of rows given in the query: `Query.values(alias, columns, rows)` (a `VALUES` list typed by column builders, on both dialects), and on Postgres `Postgres.generateSeries(alias, start, stop, step?)` and `Postgres.unnest(alias, columns, arrays, { ordinality })`.

### Patch Changes

- Updated dependencies [60b18ac]
- Updated dependencies [91900be]
- Updated dependencies [5fc7c05]
- Updated dependencies [ec0a685]
- Updated dependencies [b873a64]
- Updated dependencies [0ed6589]
- Updated dependencies [a680187]
- Updated dependencies [0a51de0]
- Updated dependencies [a34044c]
- Updated dependencies [3d923f4]
- Updated dependencies [9401028]
- Updated dependencies [2bf5f31]
  - @thomasfosterau/effect-orm@0.1.0
