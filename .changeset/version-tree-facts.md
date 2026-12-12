---
"@thomasfosterau/effect-orm-domain": minor
---

`VersionTree` takes fact-scoped levels (`kind: "fact-scoped"`): each of the level's columns lives in a `${level}_${column}` fact table keyed `(id, version)`, the views LEFT JOIN them, and `VersionChain` writes a fact only at the versions that hold a value and reads its absence as `NULL`. A level's `refinable` hook puts `ON UPDATE CASCADE` on the `(id, type)` foreign keys of it and every level below it, so a node's `type` can move to a leaf further down its path.
