---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Sources of rows given in the query: `Query.values(alias, columns, rows)` (a `VALUES` list typed by column builders, on both dialects), and on Postgres `Postgres.generateSeries(alias, start, stop, step?)` and `Postgres.unnest(alias, columns, arrays, { ordinality })`.
