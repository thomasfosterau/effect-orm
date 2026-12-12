---
"@thomasfosterau/effect-orm-pg": minor
---

Postgres hypothetical-set aggregates in `Pg.Postgres`: `hypotheticalRank(value, x)`, `hypotheticalDenseRank`, `hypotheticalPercentRank` and `hypotheticalCumeDist` (`rank(value) WITHIN GROUP (ORDER BY x)`...), with `{ direction }` and `.filter(...)`.
