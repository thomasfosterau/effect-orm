---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Effect's collections replace native `Map` and `Set`, public types included.

- `DrizzleKit.Touches` (and `touchedBy`'s result): each field is a `HashSet<string>`. Use `HashSet.has(touches.tables, name)` where you called `.has`.
- `Snapshot.dataKinds` is a `HashSet<string>`.
- `Expr.tablesOf` and `Expr.subquerySources` take and return a `MutableHashSet<string>`.
- `Connection.RequestWrites` holds a `MutableHashMap` of `MutableHashSet`s.
