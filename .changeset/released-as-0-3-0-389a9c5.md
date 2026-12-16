---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Postgres sequences and identity columns: `Pg.Sequence.make` (and `PgSchema.sequence`), migrated in place; `Sequence.nextvalDefault(seq)` for column defaults, and `defaultSql(sql, { dependsOn })` for any default that needs a schema object; `Postgres.nextval`, `currval`, `setval` and `lastval`; `.identity({ always, start, increment, ... })` for `GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, which the migrator adds, drops and alters in place (it used to refuse identity changes). Drizzle Kit comparisons now tell `ALWAYS` from `BY DEFAULT`.
