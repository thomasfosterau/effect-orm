---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

- `View.make(name, define, { naming })` derives the SQL names of a view's columns from the selection's keys (`"snake_case"` or a function), and `named(expr, name)` names one column. Materialized views and `PgSchema` views take `naming` too. Views without either keep their column names.
- `View.inline(view, alias)` reads a view's query as a subquery source or CTE, with the view's columns, instead of reading the view.
