# @thomasfosterau/effect-orm-sqlite

## 0.10.0

### Patch Changes

- ac7d3d8: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [5913377]
- Updated dependencies [ac7d3d8]
  - @thomasfosterau/effect-orm@0.10.0

## 0.9.0

### Minor Changes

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

### Patch Changes

- 57af631: - `Db.layer({ app: PgClient.layer({ url }) })` infers the layer's requirements when the inner layer is written in place, as it does for one bound to a `const` first. They were `any`, which hid missing services.
  - The Postgres, SQLite and PlanetScale packages have no import cycles, so importing `Extensions` or `Pgvector` before `Column` no longer throws "Cannot access 'make' before initialization".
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

- ec763df: Absent values are `Option`s in two more public signatures.

  - `Dialect.beginTransaction` returns an `Option.Option<string>`: `Option.none()` where the driver's own `BEGIN` should run. `TransactionOptions.isolationLevel` no longer accepts `undefined`; leave the key out instead.
  - A SQLite `Extension`'s `library()` returns an `Option.Option<Load>`, `Option.none()` for a built-in extension. Read the path with `Option.getOrUndefined(extension.library())?.path`.

- fc43179: `Migration.KindRenderer.replace` and `TypedKindRenderer.replace` now return `Option.Option<ReadonlyArray<string>>` instead of `ReadonlyArray<string> | undefined`.

  To migrate a custom kind renderer, return `Option.some(statements)` to change the object in place, or `Option.none()` where you returned `undefined`, which drops and recreates the object and its dependents. The built-in Postgres and SQLite renderers behave the same as before.

### Patch Changes

- 05bd798: Name untyped dictionaries once, in `internal/row` (`Row` for a driver's row, `UnknownFields` for an object from outside), instead of writing `Record<string, unknown>` at each site. `Database.Objects` is now a record of tables and schema objects (`Declarable`) rather than of any object, which is what `Database.make` already accepted.
- 18b0966: Optional members of options objects (`OrderOptions.nulls`, a window's `partitionBy`, `orderBy` and `frame`, and the like) are `readonly x?: T`, without `| undefined`. With `exactOptionalPropertyTypes` on, leave a key out rather than passing `undefined`.
- 1d689c1: `Column.ColumnConfig`'s `name`, `defaultValue`, `defaultSql`, `defaultFn`, `references` and `generated` are optional members: a column without one leaves the key out rather than holding `undefined`.

  sqlite-vec's `SqliteVec.type` is now typed `Expr<Option<"float32" | "int8" | "bit">>`, matching what it already decoded to. `countOf`'s condition takes any predicate, including nullable ones.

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

- @thomasfosterau/effect-orm@0.6.0

## 0.5.0

### Minor Changes

- d116671: SQL NULL is now an `Option`, never `T | null`. Breaking.

  - A nullable column, a column from the nullable side of an outer join, and any expression that can be NULL (`sum`, `max`, `lag`, `caseWhen` without `else`, `Json.get` on an optional path, …) read as `Option<T>`. A whole table selected from the nullable side of a join is an `Option` of its row.
  - Writes to a nullable column take a bare value or an `Option`; `Option.none()` writes NULL. `null` is no longer accepted.
  - `Relation.one` over a nullable key gives `Option<Row>`. Typed functions, PL/pgSQL `return`, `Explain` plans, `Session.show`, `Pragma`, the version chain and tree, Geopoly and FTS5 helpers return `Option`s where they returned `null`.
  - Optional options-object members no longer accept an explicit `undefined`: leave the key out.

  To migrate, read nullable results with `Option.getOrNull`, `Option.match` or `Option.getOrElse`, and write `Option.none()` (or leave the key out) where you wrote `null`.

### Patch Changes

- Updated dependencies [d116671]
  - @thomasfosterau/effect-orm@0.5.0

## 0.4.0

### Minor Changes

- 4ef617a: The package roots now load on Cloudflare Workers (D1, Hyperdrive) without `nodejs_compat`.

  - **Breaking:** `@thomasfosterau/effect-orm-sqlite` no longer exports `layer`, `SqliteClient` or `Config` from its root. Import them from `@thomasfosterau/effect-orm-sqlite/Client`. `@effect/sql-sqlite-node` is now an optional peer dependency: install it to use `/Client`.
  - **Breaking:** `MigrationFiles.sha256` hashes with Web Crypto and returns an `Effect<string>`, so `MigrationFiles` (and the pg root, through `DrizzleKit`) no longer imports `node:crypto`.
  - `SqliteVec` no longer imports `node:module`; `SqliteVec.loadablePath` finds the `sqlite-vec` package through `process.getBuiltinModule` when it is called.
  - `@effect/platform-node` is now an optional peer dependency of `@thomasfosterau/effect-orm`, needed only by the `effect-orm` command.

### Patch Changes

- afcef6f: JSON read back from the database is decoded with Schema, so a malformed or unexpected payload fails with a typed error instead of a defect or a wrongly typed value. `Migrator.history` fails with `StateError` on a bad state row. `Wal2json.changes` and `peek` decode each change and fail with `Wal2json.ChangeDecodeError`, naming the change; the change types are now schemas. `Explain.fromJson` returns an `Effect` that fails with a `SchemaError`, and `Explain.explain` and `Hypopg.explain` can fail with one. Geopoly polygons and composite `json`/`jsonb` fields fail to decode rather than throwing.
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

- fc5d19f: Comments: `comment(object, text)` on tables, views and every other schema object, and `.comment(text)` on columns. The Postgres migrator writes `COMMENT ON` after creating an object and changes or clears it in place; SQLite keeps no comments and leaves them out.
- ea3ce6b: Constraint options: `Constraint.exclude(...).on([expr, op], ...).where(...)` (Postgres `EXCLUDE`), `.deferrable({ initiallyDeferred })`, `.notValid()` with the migrator running `VALIDATE CONSTRAINT` once it is dropped, and SQLite's `.onConflict(resolution)` on primary keys and unique constraints. Dialect-only options are type errors on other tables.
- 153e74a: Typed query plans: `Explain.explain` on Postgres (`EXPLAIN (FORMAT JSON)`, with `analyze`, `buffers` and a `rollback` option for writes) and `Explain.queryPlan` on SQLite (`EXPLAIN QUERY PLAN` as a tree of steps).
- b13cbf8: Maintenance statements: Postgres `Maintenance.vacuum`, `analyze`, `reindex` and `cluster` on declared tables and indexes; typed SQLite `Pragma`s (`foreign_keys`, `journal_mode`, `user_version`, `table_info`, `integrity_check`, `quick_check`, `foreign_key_check`, `optimize`) with `vacuum`, `analyze` and `reindex`.
- 01dcd9e: More column types. Postgres: `interval` (as an `Interval`, or a `Duration` with `{ mode: "duration" }`), `time`, `timetz`, `localTimestamp`, `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `money` (`BigDecimal`), `bit`, `varbit`, `xml`, and the geometric types `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` (new `Interval` and `Geometric` modules). SQLite: `blob` (`Uint8Array`).
- 01dcd9e: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.
- da4be63: `Attach.make(name)` declares an attached database (`ATTACH DATABASE`), with tables queried by schema name, and `Json.tree` is `json_tree` as a typed source.
- 70a9eef: Table options: Postgres `Table.unlogged`, `Table.storage` (storage parameters), `Table.tablespace`, `Table.inherits` and partitions (`Table.partitionOf(table, parent, bound)` with range, list, hash and default bounds), and SQLite `Table.strict` and `Table.withoutRowid`. Each makes the table one of its dialect (a table of the other dialect is a type error). The Postgres migrator changes them in place (`SET LOGGED`, `SET (...)`/`RESET (...)`, `SET TABLESPACE`, `INHERIT`/`NO INHERIT`, `DETACH`/`ATTACH PARTITION`), and the SQLite migrator rebuilds the table.

### Patch Changes

- 01dcd9e: `Migrator` no longer imports `@effect/sql-sqlite-node`, so it loads on Cloudflare Workers and other runtimes without `node:sqlite`. It still loads a database's extensions first when the client is `@effect/sql-sqlite-node`'s `SqliteClient`.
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

### Patch Changes

- Updated dependencies [57a3c6a]
- Updated dependencies [f957d22]
  - @thomasfosterau/effect-orm@0.2.0

## 0.1.0

### Minor Changes

- 91900be: First release: an Effect-native, Drizzle-style SQL builder on `effect/sql`, with declared databases, typed queries for Postgres and SQLite, relations, repositories, a declarative migrator, and Alchemy and PlanetScale integrations.
- a34044c: Add `sqlColumn` and `sqlTable` Schema annotations for `Table.fromSchema` and `Table.fromModel`: `sqlColumn({ name, type })` renames a column or sets its SQL type, and `sqlTable({ naming: "snake_case" })` (or a function) names every column.
- 3d923f4: Add `Table.fromModel`: build a table from an `effect/schema` `Model.Class`. Fields the database generates become columns with defaults, insert-variant constructor defaults become app-side defaults, and the same per-field overrides as `Table.fromSchema` apply.
- 9401028: Add `Table.fromSchema` and `Column.fromSchema`: build a table from an Effect `Schema.Struct`, inferring each column's SQL type from the field's encoded side, with per-field overrides for keys, defaults, references and unsupported fields. Postgres adds uuid, timestamptz, bytea and jsonb rules; SQLite adds BLOB and json. Also fixes foreign-key columns being typed as optional on insert.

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
