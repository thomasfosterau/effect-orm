---
"@thomasfosterau/effect-orm": patch
---

- `Migrator.apply` runs a `Database.add` step that only moves data on a database that was migrated before it had a version chain. It used to take the database to be past the step, and skipped it without saying so. If you have already moved that data by hand, run `Migrator.baseline` first.
- `Migrator.baseline` records the steps of a chain as run on a database that already has migration state, when it has run none. It used to record them only on a database without any.
