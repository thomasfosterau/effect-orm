# @thomasfosterau/effect-orm-planetscale

## 0.10.0

### Patch Changes

- ac7d3d8: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [5913377]
- Updated dependencies [ac7d3d8]
  - @thomasfosterau/effect-orm@0.10.0
  - @thomasfosterau/effect-orm-pg@0.10.0

## 0.9.0

### Minor Changes

- 471769f: The migrator refuses more changes it used to make without asking.

  - `Migrator.apply` fails with a new `DatabaseAheadError` when the declaration is one the database has already moved on from, for example when an old deploy restarts after a newer one has migrated. It used to undo the newer migrations. To go back on purpose, pass `{ allowRevert: true }` or `effect-orm apply --allow-revert`. `plan.revertsTo` says when the older declaration was applied.
  - `allowDestructive` is now needed for every change that can lose data, in `apply`, migration folders and `EffectOrm.Schema`: also a column type that may not hold every old value (`double precision` to `integer`, `varchar(20)` to `varchar(10)`, `text` to `integer`), a dropped sequence or composite field, a stored column that becomes generated, and a SQLite virtual table that loses rows or columns. Dropping an FTS5 index of another table no longer needs it, because the index holds nothing of its own.
  - `plan.losses` lists what a plan can lose, and `effect-orm plan` prints it. `DestructiveMigrationError` has `losses` in place of `changes`, and `Snapshot.isDestructive` and `Snapshot.dataKinds` are gone: use `plan.losses`, or the `losses` of `Migration.render`.
  - Changing what a SQLite extension requires no longer recreates its virtual tables without their rows.
  - `Branch.preview` (PlanetScale) passes `lock` on to the migration.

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
  - @thomasfosterau/effect-orm-pg@0.9.0

## 0.8.0

### Minor Changes

- b7809ce: `PlanetScaleError.status` and `PlanetScaleError.code` are now `Option`s: `none` when the failure happened before a response (a transport or decode error) or the body carried no code. `Option.getOrUndefined(error.status)` gives the old value. `ApiClient.request`'s `query` takes only strings; leave a key out rather than passing `undefined`.
- e770735: `DatabaseError.fromSqlError` returns an `Option` of the violation instead of the violation or `undefined`. Replace `fromSqlError(e, dialect) ?? e` with `Option.getOrElse(fromSqlError(e, dialect), () => e)`.

  `Table.primaryKey` and `Table.ofColumn` return an `Option` too.

  `commentOf` returns an `Option` of the comment.

  `Observability.QueryEvent`'s `collection`, `database` and `failure` are `Option`s, and `Column.SchemaRule` returns an `Option` of the column.

  In `@thomasfosterau/effect-orm-pg`, `Interval.parse` and `Interval.toDuration`, `Roaringbitmap.deserialize` and `Composite.parseRow` return `Option`s, and `Composite.parseRow` / `formatRow` give and take each field as an `Option` (`none` for NULL).

  In `@thomasfosterau/effect-orm-planetscale`, `QueryTags.invalid` returns an `Option` of the reason.

  `Table.partitioning` and `Table.partitionOfTable` (Postgres) return `Option`s.

  `Migration.Renderer`'s `comment` takes the comment as an `Option` (`none` clears it).

### Patch Changes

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
  - @thomasfosterau/effect-orm-pg@0.8.0

## 0.7.0

### Patch Changes

- 8791c57: Name more of the object types the public API returns (such as `Migration.DefaultKinds`), so declarations say what a value holds instead of an open record.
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
  - @thomasfosterau/effect-orm-pg@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [5140c27]
  - @thomasfosterau/effect-orm-pg@0.6.0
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
- Updated dependencies [d6ecfc2]
  - @thomasfosterau/effect-orm@0.5.0
  - @thomasfosterau/effect-orm-pg@0.5.0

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
- Updated dependencies [bcbc21e]
- Updated dependencies [bcbc21e]
- Updated dependencies [8d92338]
- Updated dependencies [86b282c]
- Updated dependencies [f2beadb]
- Updated dependencies [bcbc21e]
- Updated dependencies [86b282c]
- Updated dependencies [9d4c51d]
- Updated dependencies [70a9eef]
- Updated dependencies [ad36a2c]
  - @thomasfosterau/effect-orm-pg@0.3.0
  - @thomasfosterau/effect-orm@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [57a3c6a]
- Updated dependencies [f957d22]
- Updated dependencies [927a50b]
- Updated dependencies [4de5cdc]
  - @thomasfosterau/effect-orm@0.2.0
  - @thomasfosterau/effect-orm-pg@0.2.0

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
