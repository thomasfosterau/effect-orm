# @thomasfosterau/effect-orm-sqlite

## 0.3.0

### Minor Changes

- cd84ca3: Collations: `.collate(name)` on columns (both dialects, changed in place on Postgres), a flat `collate(expr, name)` for `COLLATE` in expressions, and `Pg.Collation.make` / `Collation.copy` (and `PgSchema.collation`) for `CREATE COLLATION`.
- 08d8278: More column types. Postgres: `interval` (as an `Interval`, or a `Duration` with `{ mode: "duration" }`), `time`, `timetz`, `localTimestamp`, `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `money` (`BigDecimal`), `bit`, `varbit`, `xml`, and the geometric types `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` (new `Interval` and `Geometric` modules). SQLite: `blob` (`Uint8Array`).

### Patch Changes

- ec9692c: `Migrator` no longer imports `@effect/sql-sqlite-node`, so it loads on Cloudflare Workers and other runtimes without `node:sqlite`. It still loads a database's extensions first when the client is `@effect/sql-sqlite-node`'s `SqliteClient`.
- Updated dependencies [cd84ca3]
- Updated dependencies [aa83ff8]
- Updated dependencies [389a9c5]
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
