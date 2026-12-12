---
"@thomasfosterau/effect-orm-pg": minor
---

Set-returning functions and procedures: `Function.table` declares `RETURNS TABLE (...)` or `RETURNS SETOF table` functions, queried as typed sources (lateral when an argument reads another table); `Plpgsql.returnQuery` and `returnNext`; `Function.procedure` declares a procedure and `Function.call` runs it with `CALL`.
