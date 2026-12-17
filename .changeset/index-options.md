---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Index options: `Index.key(expr).collate(name)`, `include: [cols]` (`INCLUDE`), `nullsNotDistinct`, and `concurrently: true` with `Pg.Index.buildConcurrently(index)`, which builds the index with `CREATE INDEX CONCURRENTLY` ahead of the migration (the migration then creates it `IF NOT EXISTS`). `NULLS FIRST/LAST` in an index key is now refused on SQLite, which has no such syntax there.
