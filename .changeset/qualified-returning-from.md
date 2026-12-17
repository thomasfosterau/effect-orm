---
"@thomasfosterau/effect-orm": patch
---

On Postgres, `update(...).from(...)` and `deleteFrom(...).using(...)` qualify the columns in `returning()` with their table, as they already do in SET and WHERE. A column name shared with a FROM or USING table (usually `id`) no longer fails with `column reference "id" is ambiguous`.
