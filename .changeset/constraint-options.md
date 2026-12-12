---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Constraint options: `Constraint.exclude(...).on([expr, op], ...).where(...)` (Postgres `EXCLUDE`), `.deferrable({ initiallyDeferred })`, `.notValid()` with the migrator running `VALIDATE CONSTRAINT` once it is dropped, and SQLite's `.onConflict(resolution)` on primary keys and unique constraints. Dialect-only options are type errors on other tables.
