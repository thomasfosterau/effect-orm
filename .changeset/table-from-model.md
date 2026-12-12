---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Add `Table.fromModel`: build a table from an `effect/schema` `Model.Class`. Fields the database generates become columns with defaults, insert-variant constructor defaults become app-side defaults, and the same per-field overrides as `Table.fromSchema` apply.
