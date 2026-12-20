---
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-domain": minor
---

Rename a column's foreign key constraint in place when only its name changes. `VersionTree.tables` also accepts a typed actor column builder, including references and referential actions, while preserving the existing string column-name option.
