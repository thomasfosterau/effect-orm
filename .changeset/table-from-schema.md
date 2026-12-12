---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Add `Table.fromSchema` and `Column.fromSchema`: build a table from an Effect `Schema.Struct`, inferring each column's SQL type from the field's encoded side, with per-field overrides for keys, defaults, references and unsupported fields. Postgres adds uuid, timestamptz, bytea and jsonb rules; SQLite adds BLOB and json. Also fixes foreign-key columns being typed as optional on insert.
