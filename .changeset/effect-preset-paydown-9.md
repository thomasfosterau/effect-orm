---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-sqlite": patch
---

`Column.ColumnConfig`'s `name`, `defaultValue`, `defaultSql`, `defaultFn`, `references` and `generated` are optional members: a column without one leaves the key out rather than holding `undefined`.

sqlite-vec's `SqliteVec.type` is now typed `Expr<Option<"float32" | "int8" | "bit">>`, matching what it already decoded to. `countOf`'s condition takes any predicate, including nullable ones.
