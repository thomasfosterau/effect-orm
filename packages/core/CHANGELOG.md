# @thomasfosterau/effect-orm

## 0.10.0

### Minor Changes

- 5913377: `effect-orm check --base origin/trunk` compares a declared database with the one on another branch, for databases migrated with `apply`. It needs no database and no migration files.

  - It fails when a version the base has was removed, reordered or edited, when a change can lose data that no new version declares (`drops`, `lossy`), and when the dialect can't make a change.
  - It prints the SQL each new version runs, and marks drops, renames and new required columns, which can break the app version still deployed.
  - `VersionCheck.check({ renderer, base, database })` in `@thomasfosterau/effect-orm/VersionCheck` is the same comparison for two declarations you already have.

### Patch Changes

- ac7d3d8: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.

## 0.9.0

### Minor Changes

- 40904ef: Fewer surprises when building expressions:

  - `sql` takes a table: `` sql`(SELECT count(*) FROM ${posts})` `` writes its quoted, schema-qualified name (an alias or a derived source is written as its name), and the fragment counts as reading it, so the migrator creates the table first and reactive queries listen to it.
  - `and`, `or` and a select's `where` leave out `undefined` conditions. `and` of none holds for every row and `or` of none for no row. An `update` or `deleteFrom` whose conditions were all `undefined` throws a `DeclarationError` instead of touching every row: use `.all()`.
  - `LIMIT` and `OFFSET` numbers inside a subquery are written into the SQL instead of bound, so the same subquery in `DISTINCT ON`, `GROUP BY` and `ORDER BY` is the same expression to Postgres. A top-level query still binds them.
  - `excluded` accepts primary key and foreign key columns.
  - Passing something that is not an effect-orm expression to a clause throws a `DeclarationError` naming the clause, instead of overflowing the stack.

- f3b0089: - `returning()` writes have `.first()` (an `Option` of the first row) and `.one()` (the row, or `Cause.NoSuchElementError`), as selects do.
  - `db.execute(statement, schema)` runs a raw `sql` fragment on the primary, in the current transaction, and decodes its rows with `schema`; without a schema it discards them. Its spans and metrics have the operation `EXECUTE`.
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

- 05f4d54: **Breaking:** a client refuses a database named `batch`, `count`, `execute`, `selectDistinctOn` or `with`, as it already did for `select`, `sql` and its other members. Such a database hid the method of that name, or was hidden by it. Rename the database to connect it. The migrator records state by database name, so on a database you have already migrated, also update the `database` column of `_effect_orm_schema`, and of `_effect_orm_steps` if you use version steps.
- b10ec96: - `View.make(name, define, { naming })` derives the SQL names of a view's columns from the selection's keys (`"snake_case"` or a function), and `named(expr, name)` names one column. Materialized views and `PgSchema` views take `naming` too. Views without either keep their column names.
  - `View.inline(view, alias)` reads a view's query as a subquery source or CTE, with the view's columns, instead of reading the view.

### Patch Changes

- b478c7b: - `Migrator.apply` runs a `Database.add` step that only moves data on a database that was migrated before it had a version chain. It used to take the database to be past the step, and skipped it without saying so. If you have already moved that data by hand, run `Migrator.baseline` first.
  - `Migrator.baseline` records the steps of a chain as run on a database that already has migration state, when it has run none. It used to record them only on a database without any.
- c13d13d: The migrator drops a removed object after the changes to the objects that used it. Dropping a table together with the columns or constraints that reference it, or an enum together with the last column of its type, no longer fails on Postgres with "other objects depend on it".
- 57af631: - `Db.layer({ app: PgClient.layer({ url }) })` infers the layer's requirements when the inner layer is written in place, as it does for one bound to a `const` first. They were `any`, which hid missing services.
  - The Postgres, SQLite and PlanetScale packages have no import cycles, so importing `Extensions` or `Pgvector` before `Column` no longer throws "Cannot access 'make' before initialization".
- 409a9a7: - The Postgres migrator can give a primary key, unique or exclusion constraint a name that another table gives up in the same migration, whether that table is dropped or stays. It could fail with `relation "..." already exists`. The old constraint is renamed first.
  - A `Migration.TableRenderer` may have `namedConstraints`, for a dialect where such names are shared across tables.
- 0712bc8: The packages declare `sideEffects: false`, so bundlers drop the modules an app doesn't use. A Worker that imports its Alchemy stack for the bindings no longer loads the migrators at startup, about 90 kB less minified code.

## 0.8.0

### Minor Changes

- ec763df: Absent values are `Option`s in two more public signatures.

  - `Dialect.beginTransaction` returns an `Option.Option<string>`: `Option.none()` where the driver's own `BEGIN` should run. `TransactionOptions.isolationLevel` no longer accepts `undefined`; leave the key out instead.
  - A SQLite `Extension`'s `library()` returns an `Option.Option<Load>`, `Option.none()` for a built-in extension. Read the path with `Option.getOrUndefined(extension.library())?.path`.

- 7d85eae: Effect's collections replace native `Map` and `Set`, public types included.

  - `DrizzleKit.Touches` (and `touchedBy`'s result): each field is a `HashSet<string>`. Use `HashSet.has(touches.tables, name)` where you called `.has`.
  - `Snapshot.dataKinds` is a `HashSet<string>`.
  - `Expr.tablesOf` and `Expr.subquerySources` take and return a `MutableHashSet<string>`.
  - `Connection.RequestWrites` holds a `MutableHashMap` of `MutableHashSet`s.

- afd85f7: Constraint names and actions are `Option`s. In `Table.getConfig`, `UniqueConfig.name` and `ForeignKeyConfig.name`, `onDelete` and `onUpdate` are now `Option`s, as are the `name` of primary key, unique, foreign key and exclusion constraints, a foreign key's `onDelete` / `onUpdate` and an exclusion constraint's `where`. A check constraint's `name` stays a string. To migrate, read them with `Option.getOrUndefined(config.name)` or match on them; the builders (`Constraint.unique("name")`, `.references(..., { onDelete })`) take the same arguments as before.
- 3bd0cf0: Migration folder results use `Option` for what may be absent. `MigrationFiles.generate`'s `written` and `MigrationFiles.baseline`'s `written` and `comparison` are now `Option`s (`none` when nothing was written), and `InvalidSnapshotError.cause` is an `Option` of the `SchemaError` (`none` when the file isn't JSON). To migrate, replace `if (result.written)` with `Option.isSome(result.written)` and read `result.written.value`, or use `Option.getOrElse`.
- 08387c2: `Column.fromSchemaWith`'s dialect rule is now an `Option<SchemaRule>`: pass `Option.some(rule)`, or `Option.none()` for the portable mapping alone (what `Column.fromSchema` does).
- e762b9e: `Dialect.qualifiedName` and `Dialect.quoteQualified` take the namespace as an `Option<string>`: pass `Option.some("core")`, or `Option.none()` for an unqualified name (`Option.fromUndefinedOr(table.namespace)` from an optional field).
- e770735: `DatabaseError.fromSqlError` returns an `Option` of the violation instead of the violation or `undefined`. Replace `fromSqlError(e, dialect) ?? e` with `Option.getOrElse(fromSqlError(e, dialect), () => e)`.

  `Table.primaryKey` and `Table.ofColumn` return an `Option` too.

  `commentOf` returns an `Option` of the comment.

  `Observability.QueryEvent`'s `collection`, `database` and `failure` are `Option`s, and `Column.SchemaRule` returns an `Option` of the column.

  In `@thomasfosterau/effect-orm-pg`, `Interval.parse` and `Interval.toDuration`, `Roaringbitmap.deserialize` and `Composite.parseRow` return `Option`s, and `Composite.parseRow` / `formatRow` give and take each field as an `Option` (`none` for NULL).

  In `@thomasfosterau/effect-orm-planetscale`, `QueryTags.invalid` returns an `Option` of the reason.

  `Table.partitioning` and `Table.partitionOfTable` (Postgres) return `Option`s.

  `Migration.Renderer`'s `comment` takes the comment as an `Option` (`none` clears it).

- 1d689c1: `Column.ColumnConfig`'s `name`, `defaultValue`, `defaultSql`, `defaultFn`, `references` and `generated` are optional members: a column without one leaves the key out rather than holding `undefined`.

  sqlite-vec's `SqliteVec.type` is now typed `Expr<Option<"float32" | "int8" | "bit">>`, matching what it already decoded to. `countOf`'s condition takes any predicate, including nullable ones.

- 8d194b7: More of the metadata API gives absent values as `Option`s instead of `undefined`:

  - `Snapshot.primaryKeyOf(table)` returns `Option<{ name: Option<string>; columns }>`: `Option.none()` for a table without a primary key, and `name` is `Option.none()` when the key has no declared name.
  - `Relation`'s `AnyRelation.junction` is an `Option`: `Option.some({ table, sourceKey, targetKey })` for a relation made with `Relation.through`, `Option.none()` otherwise.
  - An `Index.Key`'s `opclass`, `order`, `nulls` and `collation` are `Option`s. The `Index.key(expr)` builder methods are unchanged.

  To migrate, read these with `Option.match` or `Option.getOrUndefined`, or test them with `Option.isSome`.

- fc43179: `Migration.KindRenderer.replace` and `TypedKindRenderer.replace` now return `Option.Option<ReadonlyArray<string>>` instead of `ReadonlyArray<string> | undefined`.

  To migrate a custom kind renderer, return `Option.some(statements)` to change the object in place, or `Option.none()` where you returned `undefined`, which drops and recreates the object and its dependents. The built-in Postgres and SQLite renderers behave the same as before.

### Patch Changes

- 05bd798: Name untyped dictionaries once, in `internal/row` (`Row` for a driver's row, `UnknownFields` for an object from outside), instead of writing `Record<string, unknown>` at each site. `Database.Objects` is now a record of tables and schema objects (`Declarable`) rather than of any object, which is what `Database.make` already accepted.
- 18b0966: Optional members of options objects (`OrderOptions.nulls`, a window's `partitionBy`, `orderBy` and `frame`, and the like) are `readonly x?: T`, without `| undefined`. With `exactOptionalPropertyTypes` on, leave a key out rather than passing `undefined`.
- 54f16f2: `DrizzleKit.isSnapshot` is a type guard (`u is { id: string; dialect: string }`), and `DatabaseError.isRetryable` names its parameter `cause`.

## 0.7.0

### Patch Changes

- 8791c57: Name more of the object types the public API returns (such as `Migration.DefaultKinds`), so declarations say what a value holds instead of an open record.
- 91e1ae4: Add `Requirement.needing` and `Requirement.providing`, which mark an object built at run time as needing or providing a feature such as a Postgres extension.
- aa101ad: Remove every `!` non-null assertion. A value that was assumed present is now read through a total function or a checked index. Malformed Postgres geometric text now fails to decode instead of producing `undefined` coordinates.

  Leave optional keys out of objects with `definedKeys` rather than a conditional spread of an empty object; the objects built are unchanged.

- ec7b4ec: Throw a tagged `DeclarationError` (exported from the root and `./DeclarationError`) instead of a bare `Error` when a declaration or query can't be built. It is still an `Error` with the same message, so existing `instanceof Error` checks and message matches keep working.
- 5af687b: Follow Effect's idioms where the Effect lint presets flagged code. A client that can't connect its declaration now dies with a `ClientConfigError`, and a missing optional peer of an Alchemy binding with a `PeerNotInstalled`, instead of a plain `Error`.

## 0.6.0

No changes in this release.

## 0.5.0

### Minor Changes

- d116671: SQL NULL is now an `Option`, never `T | null`. Breaking.

  - A nullable column, a column from the nullable side of an outer join, and any expression that can be NULL (`sum`, `max`, `lag`, `caseWhen` without `else`, `Json.get` on an optional path, …) read as `Option<T>`. A whole table selected from the nullable side of a join is an `Option` of its row.
  - Writes to a nullable column take a bare value or an `Option`; `Option.none()` writes NULL. `null` is no longer accepted.
  - `Relation.one` over a nullable key gives `Option<Row>`. Typed functions, PL/pgSQL `return`, `Explain` plans, `Session.show`, `Pragma`, the version chain and tree, Geopoly and FTS5 helpers return `Option`s where they returned `null`.
  - Optional options-object members no longer accept an explicit `undefined`: leave the key out.

  To migrate, read nullable results with `Option.getOrNull`, `Option.match` or `Option.getOrElse`, and write `Option.none()` (or leave the key out) where you wrote `null`.

## 0.4.0

### Minor Changes

- afcef6f: JSON read back from the database is decoded with Schema, so a malformed or unexpected payload fails with a typed error instead of a defect or a wrongly typed value. `Migrator.history` fails with `StateError` on a bad state row. `Wal2json.changes` and `peek` decode each change and fail with `Wal2json.ChangeDecodeError`, naming the change; the change types are now schemas. `Explain.fromJson` returns an `Effect` that fails with a `SchemaError`, and `Explain.explain` and `Hypopg.explain` can fail with one. Geopoly polygons and composite `json`/`jsonb` fields fail to decode rather than throwing.
- d80cde0: Application-side defaults run when an insert runs, not when it is compiled.

  - `Column.defaultEffect(effect)` is a default given as an effect: it runs per inserted row in the fiber that runs the insert, so it may be asynchronous and reads the caller's services (`Clock`, `Random`, ...).
  - `Table.fromModel` passes a field's constructor default (`Model.DateTimeInsert`, `Model.UuidV4Insert`, ...) through as the column's `defaultEffect` instead of running it with `Effect.runSync`. Asynchronous constructor defaults no longer die, and a `TestClock` or custom `Clock` sets `createdAt`.
  - `defaultFn` now runs when the statement runs (`yield*`, `toFragment`, `db.batch`), once per run, rather than while it is rendered. `toSQL()` previews and function bodies still run `defaultFn`s, and leave `defaultEffect` columns out.
  - Breaking for code that reads the internal batch protocol: `[BatchStepId]()` returns an `Effect` of the step.

- da7d9e5: Statements from `Query.unbound` (and view definitions) are no longer typed as runnable: running one requires `Query.UnboundQuery`, which nothing provides. They still render with `toSQL(dialect)`, embed in function and trigger bodies, and serve as subqueries. `SelectQuery`, `CompoundQuery`, `InsertQuery`, `UpdateQuery`, `DeleteQuery` and `ReturningQuery` take a new trailing type parameter for this.

  A subquery (`.as(alias)`, `Query.recursive`, a data-modifying CTE) now records the tables it reads instead of the client that built it, so a query over it runs on the calling client, on the database that has those tables. Before, it ran on the client the subquery was built from, and one built from `Query.unbound` failed at run time.

- 4ef617a: The package roots now load on Cloudflare Workers (D1, Hyperdrive) without `nodejs_compat`.

  - **Breaking:** `@thomasfosterau/effect-orm-sqlite` no longer exports `layer`, `SqliteClient` or `Config` from its root. Import them from `@thomasfosterau/effect-orm-sqlite/Client`. `@effect/sql-sqlite-node` is now an optional peer dependency: install it to use `/Client`.
  - **Breaking:** `MigrationFiles.sha256` hashes with Web Crypto and returns an `Effect<string>`, so `MigrationFiles` (and the pg root, through `DrizzleKit`) no longer imports `node:crypto`.
  - `SqliteVec` no longer imports `node:module`; `SqliteVec.loadablePath` finds the `sqlite-vec` package through `process.getBuiltinModule` when it is called.
  - `@effect/platform-node` is now an optional peer dependency of `@thomasfosterau/effect-orm`, needed only by the `effect-orm` command.

### Patch Changes

- 869635f: Add `Client.AnyDatabaseClient`, the client type for a library that queries an application's tables without knowing its declaration: every database client is assignable to it, and its builders accept any table.
- 9d98b0b: Add `Channel.subscribe`, which succeeds once `LISTEN` has registered, so a notification sent after it is never missed. Migration history and step rows take their `applied_at` from Effect's `Clock` instead of `Date.now()`.
- 4a03246: Add `inTransaction` to database clients: whether the current fiber is already inside a transaction on that database, so code that may run inside a caller's transaction (a library's store, for example) can pass transaction options only when it opens the outermost one.
- aea499a: Fix three rendering bugs found by new property tests. A `-0` literal now keeps its sign (`-0.0`). SQLite JSON paths escape a backslash in a quoted key, which SQLite read as an escape. A JSON path with a key SQLite can't address (one holding `"`) fails only when compiled for SQLite, so the same expression works on Postgres.
- 861cbad: Split the query builders into one module per statement under `internal/query/`. `Query` exports the same names and types as before; only the declaration files they come from have moved.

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
