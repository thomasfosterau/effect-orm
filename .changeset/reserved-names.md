---
"@thomasfosterau/effect-orm": minor
---

**Breaking:** a client refuses a database named `batch`, `count`, `execute`, `selectDistinctOn` or `with`, as it already did for `select`, `sql` and its other members. Such a database hid the method of that name, or was hidden by it. Rename the database to connect it. The migrator records state by database name, so on a database you have already migrated, also update the `database` column of `_effect_orm_schema`, and of `_effect_orm_steps` if you use version steps.
