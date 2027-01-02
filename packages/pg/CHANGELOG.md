# @thomasfosterau/effect-orm-pg

## 0.10.0

### Patch Changes

- ac7d3d8: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [5913377]
- Updated dependencies [ac7d3d8]
  - @thomasfosterau/effect-orm@0.10.0

## 0.9.0

### Minor Changes

- 3aa8e40: - `MigrationFiles.generate({ name })` and `effect-orm generate --name <name>` put what a migration does in its folder's name: `{timestamp}_{database}_{name}`.
  - `MigrationFiles.applyFolder(out, { ledger: true })` records applied migrations in `__alchemy_migrations`, the table Alchemy keeps, and runs only the new ones. It fails with `LedgerMismatchError`, before running anything, when an applied migration was edited or removed, or a new one sorts before it.
  - Taking over a drizzle-kit folder no longer needs a merge migration when unmerged branches changed different things. When they conflict, the error names what both changed.
- 471769f: The migrator refuses more changes it used to make without asking.

  - `Migrator.apply` fails with a new `DatabaseAheadError` when the declaration is one the database has already moved on from, for example when an old deploy restarts after a newer one has migrated. It used to undo the newer migrations. To go back on purpose, pass `{ allowRevert: true }` or `effect-orm apply --allow-revert`. `plan.revertsTo` says when the older declaration was applied.
  - `allowDestructive` is now needed for every change that can lose data, in `apply`, migration folders and `EffectOrm.Schema`: also a column type that may not hold every old value (`double precision` to `integer`, `varchar(20)` to `varchar(10)`, `text` to `integer`), a dropped sequence or composite field, a stored column that becomes generated, and a SQLite virtual table that loses rows or columns. Dropping an FTS5 index of another table no longer needs it, because the index holds nothing of its own.
  - `plan.losses` lists what a plan can lose, and `effect-orm plan` prints it. `DestructiveMigrationError` has `losses` in place of `changes`, and `Snapshot.isDestructive` and `Snapshot.dataKinds` are gone: use `plan.losses`, or the `losses` of `Migration.render`.
  - Changing what a SQLite extension requires no longer recreates its virtual tables without their rows.
  - `Branch.preview` (PlanetScale) passes `lock` on to the migration.

- ec7e227: `Database.add` takes named versions, which list only what changed: `db.pipe(Database.add("split-name", { users }, { drops, lossy, renames, run }))`. The rest of the database carries over.

  - `drops` and `lossy` declare what the version may lose, so it needs no `allowDestructive`, and anything else it would lose is still refused. `renames` renames tables and columns in place. `run` moves data between the version's expand and contract DDL.
  - A database records the names of the versions it has run. Versions that two branches add no longer clash, unless they change the same object. A declaration that lacks a version the database has run fails with `DatabaseAheadError`, even if its schema was never applied there.
  - `Database.add(previous, objects, step)` works as before, and named versions can follow it.
  - The plan has `versions`, `undeclared` and `accepted`, and each of its steps a `name`. `DatabaseAheadError` has `versions`, and its `appliedAt` is an `Option`. The `losses` of `Migration.render` are `{ description }` objects.
  - View definitions and set operations (`union`, `intersect`...) type check much faster: a schema of 200 tables and 150 views creates a quarter fewer types.

- b10ec96: - `View.make(name, define, { naming })` derives the SQL names of a view's columns from the selection's keys (`"snake_case"` or a function), and `named(expr, name)` names one column. Materialized views and `PgSchema` views take `naming` too. Views without either keep their column names.
  - `View.inline(view, alias)` reads a view's query as a subquery source or CTE, with the view's columns, instead of reading the view.

### Patch Changes

- 57af631: - `Db.layer({ app: PgClient.layer({ url }) })` infers the layer's requirements when the inner layer is written in place, as it does for one bound to a `const` first. They were `any`, which hid missing services.
  - The Postgres, SQLite and PlanetScale packages have no import cycles, so importing `Extensions` or `Pgvector` before `Column` no longer throws "Cannot access 'make' before initialization".
- 409a9a7: - The Postgres migrator can give a primary key, unique or exclusion constraint a name that another table gives up in the same migration, whether that table is dropped or stays. It could fail with `relation "..." already exists`. The old constraint is renamed first.
  - A `Migration.TableRenderer` may have `namedConstraints`, for a dialect where such names are shared across tables.
- 0712bc8: The packages declare `sideEffects: false`, so bundlers drop the modules an app doesn't use. A Worker that imports its Alchemy stack for the bindings no longer loads the migrators at startup, about 90 kB less minified code.
- Updated dependencies [b478c7b]
- Updated dependencies [c13d13d]
- Updated dependencies [40904ef]
- Updated dependencies [f3b0089]
- Updated dependencies [57af631]
- Updated dependencies [3aa8e40]
- Updated dependencies [471769f]
- Updated dependencies [ec7e227]
- Updated dependencies [05f4d54]
- Updated dependencies [409a9a7]
- Updated dependencies [0712bc8]
- Updated dependencies [b10ec96]
  - @thomasfosterau/effect-orm@0.9.0

## 0.8.0

### Minor Changes

- 7d85eae: Effect's collections replace native `Map` and `Set`, public types included.

  - `DrizzleKit.Touches` (and `touchedBy`'s result): each field is a `HashSet<string>`. Use `HashSet.has(touches.tables, name)` where you called `.has`.
  - `Snapshot.dataKinds` is a `HashSet<string>`.
  - `Expr.tablesOf` and `Expr.subquerySources` take and return a `MutableHashSet<string>`.
  - `Connection.RequestWrites` holds a `MutableHashMap` of `MutableHashSet`s.

- f4605fb: `Function.Declaration`, `Function.make`, `Aggregate.make`, `Aggregate.Options`, `Operator.make`, `Operator.Options` and `Operator.Operator` mark a missing return, result or left operand type with `never` instead of `undefined`. Leaving the type out works as before. If you named the parameter yourself, write `never` where you wrote `undefined` (for example `Function.Declaration<Args, never>` for a function that returns nothing, or `Operator.Operator<never, R, T>` for a prefix operator).
- e770735: `DatabaseError.fromSqlError` returns an `Option` of the violation instead of the violation or `undefined`. Replace `fromSqlError(e, dialect) ?? e` with `Option.getOrElse(fromSqlError(e, dialect), () => e)`.

  `Table.primaryKey` and `Table.ofColumn` return an `Option` too.

  `commentOf` returns an `Option` of the comment.

  `Observability.QueryEvent`'s `collection`, `database` and `failure` are `Option`s, and `Column.SchemaRule` returns an `Option` of the column.

  In `@thomasfosterau/effect-orm-pg`, `Interval.parse` and `Interval.toDuration`, `Roaringbitmap.deserialize` and `Composite.parseRow` return `Option`s, and `Composite.parseRow` / `formatRow` give and take each field as an `Option` (`none` for NULL).

  In `@thomasfosterau/effect-orm-planetscale`, `QueryTags.invalid` returns an `Option` of the reason.

  `Table.partitioning` and `Table.partitionOfTable` (Postgres) return `Option`s.

  `Migration.Renderer`'s `comment` takes the comment as an `Option` (`none` clears it).

- fc43179: `Migration.KindRenderer.replace` and `TypedKindRenderer.replace` now return `Option.Option<ReadonlyArray<string>>` instead of `ReadonlyArray<string> | undefined`.

  To migrate a custom kind renderer, return `Option.some(statements)` to change the object in place, or `Option.none()` where you returned `undefined`, which drops and recreates the object and its dependents. The built-in Postgres and SQLite renderers behave the same as before.

- 7d516d8: `Range.infoOf` returns an `Option` of the range's info instead of `undefined` when the schema isn't a range. `Table.tablespace`'s name is an optional parameter rather than `string | undefined`. Migration: wrap callers of `infoOf` in `Option.match` (or `Option.getOrUndefined`); `tablespace` callers need no change.

### Patch Changes

- 05bd798: Name untyped dictionaries once, in `internal/row` (`Row` for a driver's row, `UnknownFields` for an object from outside), instead of writing `Record<string, unknown>` at each site. `Database.Objects` is now a record of tables and schema objects (`Declarable`) rather than of any object, which is what `Database.make` already accepted.
- 18b0966: Optional members of options objects (`OrderOptions.nulls`, a window's `partitionBy`, `orderBy` and `frame`, and the like) are `readonly x?: T`, without `| undefined`. With `exactOptionalPropertyTypes` on, leave a key out rather than passing `undefined`.
- 6c580a9: Changing a generated column's expression no longer loses what is declared over the column. Postgres drops a column's indexes, statistics, constraints and comment with it, and the migrator now puts them back in the same migration. It also recreates the triggers, policies and publications that stopped the column being dropped.

  A database that already lost some this way still records them as present: `effect-orm verify` lists what is missing.

- 54f16f2: `DrizzleKit.isSnapshot` is a type guard (`u is { id: string; dialect: string }`), and `DatabaseError.isRetryable` names its parameter `cause`.
- Updated dependencies [ec763df]
- Updated dependencies [7d85eae]
- Updated dependencies [afd85f7]
- Updated dependencies [3bd0cf0]
- Updated dependencies [08387c2]
- Updated dependencies [e762b9e]
- Updated dependencies [05bd798]
- Updated dependencies [18b0966]
- Updated dependencies [e770735]
- Updated dependencies [1d689c1]
- Updated dependencies [8d194b7]
- Updated dependencies [fc43179]
- Updated dependencies [54f16f2]
  - @thomasfosterau/effect-orm@0.8.0

## 0.7.0

### Patch Changes

- 8791c57: Name more of the object types the public API returns (such as `Migration.DefaultKinds`), so declarations say what a value holds instead of an open record.
- 91e1ae4: Add `Requirement.needing` and `Requirement.providing`, which mark an object built at run time as needing or providing a feature such as a Postgres extension.
- aa101ad: Remove every `!` non-null assertion. A value that was assumed present is now read through a total function or a checked index. Malformed Postgres geometric text now fails to decode instead of producing `undefined` coordinates.

  Leave optional keys out of objects with `definedKeys` rather than a conditional spread of an empty object; the objects built are unchanged.

- ec7b4ec: Throw a tagged `DeclarationError` (exported from the root and `./DeclarationError`) instead of a bare `Error` when a declaration or query can't be built. It is still an `Error` with the same message, so existing `instanceof Error` checks and message matches keep working.
- 5af687b: Follow Effect's idioms where the Effect lint presets flagged code. A client that can't connect its declaration now dies with a `ClientConfigError`, and a missing optional peer of an Alchemy binding with a `PeerNotInstalled`, instead of a plain `Error`.
- Updated dependencies [8791c57]
- Updated dependencies [91e1ae4]
- Updated dependencies [aa101ad]
- Updated dependencies [ec7b4ec]
- Updated dependencies [5af687b]
  - @thomasfosterau/effect-orm@0.7.0

## 0.6.0

### Patch Changes

- 5140c27: Rename a column's foreign key constraint in place when only its name changes. `VersionTree.tables` also accepts a typed actor column builder, including references and referential actions, while preserving the existing string column-name option.
- @thomasfosterau/effect-orm@0.6.0

## 0.5.0

### Minor Changes

- d116671: SQL NULL is now an `Option`, never `T | null`. Breaking.

  - A nullable column, a column from the nullable side of an outer join, and any expression that can be NULL (`sum`, `max`, `lag`, `caseWhen` without `else`, `Json.get` on an optional path, …) read as `Option<T>`. A whole table selected from the nullable side of a join is an `Option` of its row.
  - Writes to a nullable column take a bare value or an `Option`; `Option.none()` writes NULL. `null` is no longer accepted.
  - `Relation.one` over a nullable key gives `Option<Row>`. Typed functions, PL/pgSQL `return`, `Explain` plans, `Session.show`, `Pragma`, the version chain and tree, Geopoly and FTS5 helpers return `Option`s where they returned `null`.
  - Optional options-object members no longer accept an explicit `undefined`: leave the key out.

  To migrate, read nullable results with `Option.getOrNull`, `Option.match` or `Option.getOrElse`, and write `Option.none()` (or leave the key out) where you wrote `null`.

- d6ecfc2: **Breaking:** `VersionTree` and `VersionChain` move out of `@thomasfosterau/effect-orm-pg` into a new package, `@thomasfosterau/effect-orm-domain`, the adapter for [effect-domain](https://github.com/thomasfosterau/effect-domain). Import them from `@thomasfosterau/effect-orm-domain` instead of `Pg.VersionTree` and `Pg.VersionChain`, and add `@thomasfosterau/effect-domain` (a peer). The tree's model is now effect-domain's `VersionTree`: `define` checks the same declarations with the same messages, but throws effect-domain's `DeclarationError` rather than `VersionTreeError`, and a `Level`'s `parent` and `keyed` are `Option`s. `tables`, `views`, `group` and every `VersionChain` operation are unchanged.

### Patch Changes

- Updated dependencies [d116671]
  - @thomasfosterau/effect-orm@0.5.0

## 0.4.0

### Minor Changes

- afcef6f: JSON read back from the database is decoded with Schema, so a malformed or unexpected payload fails with a typed error instead of a defect or a wrongly typed value. `Migrator.history` fails with `StateError` on a bad state row. `Wal2json.changes` and `peek` decode each change and fail with `Wal2json.ChangeDecodeError`, naming the change; the change types are now schemas. `Explain.fromJson` returns an `Effect` that fails with a `SchemaError`, and `Explain.explain` and `Hypopg.explain` can fail with one. Geopoly polygons and composite `json`/`jsonb` fields fail to decode rather than throwing.

### Patch Changes

- 9d98b0b: Add `Channel.subscribe`, which succeeds once `LISTEN` has registered, so a notification sent after it is never missed. Migration history and step rows take their `applied_at` from Effect's `Clock` instead of `Date.now()`.
- da7d9e5: Statements from `Query.unbound` (and view definitions) are no longer typed as runnable: running one requires `Query.UnboundQuery`, which nothing provides. They still render with `toSQL(dialect)`, embed in function and trigger bodies, and serve as subqueries. `SelectQuery`, `CompoundQuery`, `InsertQuery`, `UpdateQuery`, `DeleteQuery` and `ReturningQuery` take a new trailing type parameter for this.

  A subquery (`.as(alias)`, `Query.recursive`, a data-modifying CTE) now records the tables it reads instead of the client that built it, so a query over it runs on the calling client, on the database that has those tables. Before, it ran on the client the subquery was built from, and one built from `Query.unbound` failed at run time.

- Updated dependencies [869635f]
- Updated dependencies [9d98b0b]
- Updated dependencies [afcef6f]
- Updated dependencies [d80cde0]
- Updated dependencies [4a03246]
- Updated dependencies [aea499a]
- Updated dependencies [861cbad]
- Updated dependencies [da7d9e5]
- Updated dependencies [4ef617a]
  - @thomasfosterau/effect-orm@0.4.0

## 0.3.0

### Minor Changes

- 44a422a: `Aggregate.make` (`CREATE AGGREGATE`, callable in queries with `.filter` and `.over`), `Operator.make` (`CREATE OPERATOR`, callable with typed operands) and `Cast.make` (`CREATE CAST`).
- fc5d19f: Comments: `comment(object, text)` on tables, views and every other schema object, and `.comment(text)` on columns. The Postgres migrator writes `COMMENT ON` after creating an object and changes or clears it in place; SQLite keeps no comments and leaves them out.
- 9001ede: Postgres composite types: `Composite.make(name, fields)` and `Column.compositeOf(type)`, read and written as typed objects, with `Composite.value` for parameters. The migrator adds and drops fields in place.
- ea3ce6b: Constraint options: `Constraint.exclude(...).on([expr, op], ...).where(...)` (Postgres `EXCLUDE`), `.deferrable({ initiallyDeferred })`, `.notValid()` with the migrator running `VALIDATE CONSTRAINT` once it is dropped, and SQLite's `.onConflict(resolution)` on primary keys and unique constraints. Dialect-only options are type errors on other tables.
- d578233: Server-side cursors: `Cursor.stream(query, { batchSize })` streams a built query with `DECLARE` / `FETCH`, and `Cursor.open(query, { scroll })` gives a scoped cursor with `fetch` and `move`, rows decoded like the query's.
- 27f9ec5: Custom range types: `Type.range(name, subtype, options)` (`CREATE TYPE ... AS RANGE`), with `Column.rangeOf` and `Column.multirangeOf` decoding to `Range` values that the `Postgres.range*` operators accept.
- 153e74a: Typed query plans: `Explain.explain` on Postgres (`EXPLAIN (FORMAT JSON)`, with `analyze`, `buffers` and a `rollback` option for writes) and `Explain.queryPlan` on SQLite (`EXPLAIN QUERY PLAN` as a tree of steps).
- 25021d3: Index options: `Index.key(expr).collate(name)`, `include: [cols]` (`INCLUDE`), `nullsNotDistinct`, and `concurrently: true` with `Pg.Index.buildConcurrently(index)`, which builds the index with `CREATE INDEX CONCURRENTLY` ahead of the migration (the migration then creates it `IF NOT EXISTS`). `NULLS FIRST/LAST` in an index key is now refused on SQLite, which has no such syntax there.
- 8f3cecb: `LISTEN` / `NOTIFY` with typed payloads: `Channel.json`, `Channel.text` and `Channel.make` declare a channel, `Channel.notify` sends (on commit inside a transaction) and `Channel.listen` is a `Stream` of decoded payloads.
- b13cbf8: Maintenance statements: Postgres `Maintenance.vacuum`, `analyze`, `reindex` and `cluster` on declared tables and indexes; typed SQLite `Pragma`s (`foreign_keys`, `journal_mode`, `user_version`, `table_info`, `integrity_check`, `quick_check`, `foreign_key_check`, `optimize`) with `vacuum`, `analyze` and `reindex`.
- 01dcd9e: More column types. Postgres: `interval` (as an `Interval`, or a `Duration` with `{ mode: "duration" }`), `time`, `timetz`, `localTimestamp`, `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `money` (`BigDecimal`), `bit`, `varbit`, `xml`, and the geometric types `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` (new `Interval` and `Geometric` modules). SQLite: `blob` (`Uint8Array`).
- 01dcd9e: `VersionTree` takes fact-scoped levels (`kind: "fact-scoped"`): each of the level's columns lives in a `${level}_${column}` fact table keyed `(id, version)`, the views LEFT JOIN them, and `VersionChain` writes a fact only at the versions that hold a value and reads its absence as `NULL`. A level's `refinable` hook puts `ON UPDATE CASCADE` on the `(id, type)` foreign keys of it and every level below it, so a node's `type` can move to a leaf further down its path.
- 01dcd9e: `Pg.Session`: `set` / `show` / `reset` for configuration parameters (`SET [LOCAL]`), `setRole` / `resetRole`, `lockTable` (`LOCK TABLE ... IN <mode> MODE [NOWAIT]`), and advisory locks (`advisoryXactLock`, `tryAdvisoryXactLock`, `advisoryLock`, `tryAdvisoryLock`, `advisoryUnlock`, `advisoryUnlockAll`, each shared or exclusive).
- 01dcd9e: Postgres range and multirange types: `Column.int4range()`, `int8range`, `numrange`, `daterange`, `tsrange`, `tstzrange` and their multiranges decode to typed `Range<T>` values (`Range.make`, `Range.empty`), and `Postgres.rangeContains`, `rangeContainedBy`, `rangeOverlaps`, `rangeAdjacent`, `rangeBefore`, `rangeAfter`, `rangeUnion`, `rangeIntersection`, `rangeDifference`, `rangeLower`, `rangeUpper`, `rangeIsEmpty` (and the other bound flags), `rangeMerge` and `range(...)` are typed by the element type.
- 01dcd9e: Postgres sequences and identity columns: `Pg.Sequence.make` (and `PgSchema.sequence`), migrated in place; `Sequence.nextvalDefault(seq)` for column defaults, and `defaultSql(sql, { dependsOn })` for any default that needs a schema object; `Postgres.nextval`, `currval`, `setval` and `lastval`; `.identity({ always, start, increment, ... })` for `GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, which the migrator adds, drops and alters in place (it used to refuse identity changes). Drizzle Kit comparisons now tell `ALWAYS` from `BY DEFAULT`.
- 01dcd9e: Postgres arrays as values: `Postgres.array(...)` (`ARRAY[...]`), `Postgres.at` (subscripts) and `Postgres.slice`, and `arrayLength`, `cardinality`, `arrayPosition`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayRemove` and `arrayToString`, typed by the array's element type.
- 01dcd9e: Row-level security: `Table.rowLevelSecurity(table, { force })` and `Policy.make(name, table, { as, for, to, using, withCheck })`, with conditions typed to the table's own columns, migrated in place (`ALTER POLICY`, `ENABLE`/`FORCE ROW LEVEL SECURITY`). `Postgres.currentSetting`, `setConfig`, `currentUser` and `sessionUser`.
- 01dcd9e: `MigrationFiles.applyFolder(out)` runs a migration folder against a fresh database, for test databases. effect-orm-pg's new `Testing` module runs a test in a transaction that always rolls back (`rolledBack`, retrying connect failures), checks a failing write inside a savepoint (`attempt`), and tells a connect failure from a test's own error (`isRetryableConnectFailure`).
- 01dcd9e: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.
- 86b282c: Row-level security fails closed by default.

  - `Postgres.setConfig(name, value)` now sets the parameter for the current transaction (`set_config(..., true)`, as `SET LOCAL`). A session-level setting outlives the request on a pooled connection, so the next request to borrow it could run as the previous user. Pass `{ session: true }` for the old behaviour; the `local` option is gone (`{ local: true }` is now the default, so drop it).
  - New `Postgres.withSettings(effect, { "app.user": userId })` runs `effect` in a transaction with the settings set for that transaction only: the way to tell policies who is asking.
  - `Policy.make` throws when its table is not wrapped in `Table.rowLevelSecurity`, instead of creating a policy that never applies.
  - `Table.rowLevelSecurity(table)` now forces row-level security (`FORCE ROW LEVEL SECURITY`), so the table's owner is held to its policies too. On the next migration, tables declared without `force` get `ALTER TABLE ... FORCE ROW LEVEL SECURITY`. To keep the owner bypassing the policies, declare `Table.rowLevelSecurity(table, { force: false })`.

- f2beadb: Set-returning functions and procedures: `Function.table` declares `RETURNS TABLE (...)` or `RETURNS SETOF table` functions, queried as typed sources (lateral when an argument reads another table); `Plpgsql.returnQuery` and `returnNext`; `Function.procedure` declares a procedure and `Function.call` runs it with `CALL`.
- 9d4c51d: `Statistics.make` (`CREATE STATISTICS` over typed columns and expressions), `Publication.make` (`CREATE PUBLICATION`, with typed per-table column lists and row filters) and `EventTrigger.make` (`CREATE EVENT TRIGGER`). The migrator changes statistics targets, publication tables and actions, and event trigger enablement in place.
- 70a9eef: Table options: Postgres `Table.unlogged`, `Table.storage` (storage parameters), `Table.tablespace`, `Table.inherits` and partitions (`Table.partitionOf(table, parent, bound)` with range, list, hash and default bounds), and SQLite `Table.strict` and `Table.withoutRowid`. Each makes the table one of its dialect (a table of the other dialect is a type error). The Postgres migrator changes them in place (`SET LOGGED`, `SET (...)`/`RESET (...)`, `SET TABLESPACE`, `INHERIT`/`NO INHERIT`, `DETACH`/`ATTACH PARTITION`), and the SQLite migrator rebuilds the table.

### Patch Changes

- 9aad330: `Catalog.verify` (and `Migrator.dialect.verify`) works over `@effect/sql-pg`. It read the catalogs' `"char"` columns (`attidentity`, `attgenerated`, `contype` and the foreign-key actions) without a cast, so the binary protocol returned a NUL byte for an empty one and decoding failed. They are now read as `text`.

  It also works on Postgres 14: it read `pg_index.indnullsnotdistinct`, which arrived in Postgres 15.

  Its comparison no longer reports what Postgres adds when it stores an expression: a default or partial-index predicate whose literal is cast to a schema-qualified type (`'a'::core.mood`) matches the declared `'a'`, and a check or index that a declared raw object creates under its own name is no longer "in the database, but not declared".

- bcbc21e: `Postgres.withSettings`, `Pgvector.withSearch` and `Pgvectorscale.withSearch` set all their parameters in one `SELECT set_config(...), set_config(...)` statement instead of one round trip each. They are still local to the transaction.
- 86b282c: Refuse text that could forge or escape SQL structure. Names, inlined literals and raw text (JSON path keys among them) containing a NUL character now throw when compiled, since compiled SQL marks its parameter slots with NUL. `PgHintPlan` throws on hint text containing `/*` or `*/` instead of stripping `*/` once (which `**//` survived), and `PgHintPlan.set` accepts only plain values (`64MB`, `off`, `0.5`), now written unquoted.
- ad36a2c: `VersionChain` no longer writes generated columns. It read them back into a node's state and then wrote them into the next version (an update, delete or restore), which Postgres refuses with "cannot insert a non-DEFAULT value into column". Generated columns on a level, its stable table or its keyed table are still read back.

  `create`'s `keyed` input is typed by the keyed table's insert shape, so a generated (or defaulted) keyed column is no longer required there.

- Updated dependencies [fc5d19f]
- Updated dependencies [ea3ce6b]
- Updated dependencies [25021d3]
- Updated dependencies [05c7c19]
- Updated dependencies [030f576]
- Updated dependencies [8d92338]
- Updated dependencies [030f576]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [bcbc21e]
- Updated dependencies [bcbc21e]
- Updated dependencies [8d92338]
- Updated dependencies [86b282c]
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
