---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Comments: `comment(object, text)` on tables, views and every other schema object, and `.comment(text)` on columns. The Postgres migrator writes `COMMENT ON` after creating an object and changes or clears it in place; SQLite keeps no comments and leaves them out.
