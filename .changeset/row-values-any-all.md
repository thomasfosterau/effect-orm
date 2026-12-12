---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Row values: `row(a, b, ...)` compares with another row or a tuple of values (`gt(row(t.at, t.id), [at, id])`, tuple `inArray`), on both dialects. Postgres quantified comparisons: `Postgres.any(...)` and `Postgres.all(...)` over a one-field subquery or an array expression, as the right side of `eq`, `gt`...
