---
"@thomasfosterau/effect-orm": patch
---

Inlined number literals (column defaults, view and function bodies) render `NaN`, `Infinity` and `-Infinity` as `'NaN'::float8`, `'Infinity'::float8` and `'-Infinity'::float8` on Postgres, and the infinities as `9e999` and `-9e999` on SQLite, instead of bare identifiers the database rejects. SQLite has no NaN literal, so inlining NaN there throws.
