# @thomasfosterau/effect-orm-alchemy

## 0.10.0

### Patch Changes

- ac7d3d8: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [5913377]
- Updated dependencies [ac7d3d8]
  - @thomasfosterau/effect-orm@0.10.0
  - @thomasfosterau/effect-orm-pg@0.10.0
  - @thomasfosterau/effect-orm-sqlite@0.10.0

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

### Patch Changes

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
  - @thomasfosterau/effect-orm-pg@0.9.0
  - @thomasfosterau/effect-orm-sqlite@0.9.0

## 0.8.0

### Minor Changes

- 3bd0cf0: Migration folder results use `Option` for what may be absent. `MigrationFiles.generate`'s `written` and `MigrationFiles.baseline`'s `written` and `comparison` are now `Option`s (`none` when nothing was written), and `InvalidSnapshotError.cause` is an `Option` of the `SchemaError` (`none` when the file isn't JSON). To migrate, replace `if (result.written)` with `Option.isSome(result.written)` and read `result.written.value`, or use `Option.getOrElse`.

### Patch Changes

- 05bd798: Name untyped dictionaries once, in `internal/row` (`Row` for a driver's row, `UnknownFields` for an object from outside), instead of writing `Record<string, unknown>` at each site. `Database.Objects` is now a record of tables and schema objects (`Declarable`) rather than of any object, which is what `Database.make` already accepted.
- 18b0966: Optional members of options objects (`OrderOptions.nulls`, a window's `partitionBy`, `orderBy` and `frame`, and the like) are `readonly x?: T`, without `| undefined`. With `exactOptionalPropertyTypes` on, leave a key out rather than passing `undefined`.
- Updated dependencies [ec763df]
- Updated dependencies [7d85eae]
- Updated dependencies [afd85f7]
- Updated dependencies [f4605fb]
- Updated dependencies [3bd0cf0]
- Updated dependencies [08387c2]
- Updated dependencies [e762b9e]
- Updated dependencies [05bd798]
- Updated dependencies [18b0966]
- Updated dependencies [e770735]
- Updated dependencies [1d689c1]
- Updated dependencies [8d194b7]
- Updated dependencies [fc43179]
- Updated dependencies [7d516d8]
- Updated dependencies [6c580a9]
- Updated dependencies [54f16f2]
  - @thomasfosterau/effect-orm@0.8.0
  - @thomasfosterau/effect-orm-sqlite@0.8.0
  - @thomasfosterau/effect-orm-pg@0.8.0

## 0.7.0

### Patch Changes

- aa101ad: Remove every `!` non-null assertion. A value that was assumed present is now read through a total function or a checked index. Malformed Postgres geometric text now fails to decode instead of producing `undefined` coordinates.

  Leave optional keys out of objects with `definedKeys` rather than a conditional spread of an empty object; the objects built are unchanged.

- 5af687b: Follow Effect's idioms where the Effect lint presets flagged code. A client that can't connect its declaration now dies with a `ClientConfigError`, and a missing optional peer of an Alchemy binding with a `PeerNotInstalled`, instead of a plain `Error`.
- Updated dependencies [8791c57]
- Updated dependencies [91e1ae4]
- Updated dependencies [aa101ad]
- Updated dependencies [ec7b4ec]
- Updated dependencies [5af687b]
  - @thomasfosterau/effect-orm@0.7.0
  - @thomasfosterau/effect-orm-pg@0.7.0
  - @thomasfosterau/effect-orm-sqlite@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [5140c27]
  - @thomasfosterau/effect-orm-pg@0.6.0
  - @thomasfosterau/effect-orm@0.6.0
  - @thomasfosterau/effect-orm-sqlite@0.6.0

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
- Updated dependencies [d6ecfc2]
  - @thomasfosterau/effect-orm@0.5.0
  - @thomasfosterau/effect-orm-pg@0.5.0
  - @thomasfosterau/effect-orm-sqlite@0.5.0

## 0.4.0

### Patch Changes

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
  - @thomasfosterau/effect-orm-pg@0.4.0
  - @thomasfosterau/effect-orm-sqlite@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [44a422a]
- Updated dependencies [9aad330]
- Updated dependencies [fc5d19f]
- Updated dependencies [9001ede]
- Updated dependencies [ea3ce6b]
- Updated dependencies [d578233]
- Updated dependencies [27f9ec5]
- Updated dependencies [153e74a]
- Updated dependencies [25021d3]
- Updated dependencies [8f3cecb]
- Updated dependencies [b13cbf8]
- Updated dependencies [05c7c19]
- Updated dependencies [030f576]
- Updated dependencies [8d92338]
- Updated dependencies [030f576]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [bcbc21e]
- Updated dependencies [bcbc21e]
- Updated dependencies [8d92338]
- Updated dependencies [86b282c]
- Updated dependencies [f2beadb]
- Updated dependencies [bcbc21e]
- Updated dependencies [86b282c]
- Updated dependencies [da4be63]
- Updated dependencies [9d4c51d]
- Updated dependencies [70a9eef]
- Updated dependencies [ad36a2c]
  - @thomasfosterau/effect-orm-pg@0.3.0
  - @thomasfosterau/effect-orm@0.3.0
  - @thomasfosterau/effect-orm-sqlite@0.3.0

## 0.2.0

### Minor Changes

- 5e0f10a: `EffectOrm.Schema` takes the declared database lazily too: `database: { module, export }` (a module path relative to the working directory, like `Drizzle.Schema`) or `database: () => import(...)`. It is loaded only when the plan resolves the resource's props, so a stack module that Workers import for their bindings no longer builds the schema at Worker startup. Also exports `loadDatabase` and `schemaProps`.

### Patch Changes

- Updated dependencies [57a3c6a]
- Updated dependencies [f957d22]
- Updated dependencies [927a50b]
- Updated dependencies [4de5cdc]
  - @thomasfosterau/effect-orm@0.2.0
  - @thomasfosterau/effect-orm-pg@0.2.0
  - @thomasfosterau/effect-orm-sqlite@0.2.0

## 0.1.0

### Minor Changes

- 91900be: First release: an Effect-native, Drizzle-style SQL builder on `effect/sql`, with declared databases, typed queries for Postgres and SQLite, relations, repositories, a declarative migrator, and Alchemy and PlanetScale integrations.

### Patch Changes

- Updated dependencies [60b18ac]
- Updated dependencies [91900be]
- Updated dependencies [5fc7c05]
- Updated dependencies [ec0a685]
- Updated dependencies [b873a64]
- Updated dependencies [14d2696]
- Updated dependencies [0ed6589]
- Updated dependencies [a680187]
- Updated dependencies [0a51de0]
- Updated dependencies [a34044c]
- Updated dependencies [3d923f4]
- Updated dependencies [9401028]
- Updated dependencies [2bf5f31]
  - @thomasfosterau/effect-orm@0.1.0
  - @thomasfosterau/effect-orm-pg@0.1.0
  - @thomasfosterau/effect-orm-sqlite@0.1.0
