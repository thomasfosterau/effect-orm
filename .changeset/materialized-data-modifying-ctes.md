---
"@thomasfosterau/effect-orm": minor
---

CTEs: `query.as(name, { materialized })` renders `AS MATERIALIZED` / `AS NOT MATERIALIZED` on both dialects, and on Postgres a write's `returning(...).as(name)` is a data-modifying CTE, typed by its returned rows, that the query reading it (including `insert(...).select(query)`) puts in its `WITH`.
