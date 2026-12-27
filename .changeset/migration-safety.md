---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
"@thomasfosterau/effect-orm-alchemy": minor
"@thomasfosterau/effect-orm-planetscale": minor
---

The migrator refuses more changes it used to make without asking.

- `Migrator.apply` fails with a new `DatabaseAheadError` when the declaration is one the database has already moved on from, for example when an old deploy restarts after a newer one has migrated. It used to undo the newer migrations. To go back on purpose, pass `{ allowRevert: true }` or `effect-orm apply --allow-revert`. `plan.revertsTo` says when the older declaration was applied.
- `allowDestructive` is now needed for every change that can lose data, in `apply`, migration folders and `EffectOrm.Schema`: also a column type that may not hold every old value (`double precision` to `integer`, `varchar(20)` to `varchar(10)`, `text` to `integer`), a dropped sequence or composite field, a stored column that becomes generated, and a SQLite virtual table that loses rows or columns. Dropping an FTS5 index of another table no longer needs it, because the index holds nothing of its own.
- `plan.losses` lists what a plan can lose, and `effect-orm plan` prints it. `DestructiveMigrationError` has `losses` in place of `changes`, and `Snapshot.isDestructive` and `Snapshot.dataKinds` are gone: use `plan.losses`, or the `losses` of `Migration.render`.
- Changing what a SQLite extension requires no longer recreates its virtual tables without their rows.
- `Branch.preview` (PlanetScale) passes `lock` on to the migration.
