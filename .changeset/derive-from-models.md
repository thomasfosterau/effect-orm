---
"@thomasfosterau/effect-orm-model": minor
"@thomasfosterau/effect-orm-domain": minor
---

A new package, `@thomasfosterau/effect-orm-model`, derives tables from annotated Effect Schemas.

- `Annotation.dbColumn` says which column a field backs: its name, kind, nullability, default and foreign key. The module imports only `effect`, so a models package can use it without loading the ORM.
- `Derive.columnsWith(builders)` turns a model's fields into typed columns with the builders you supply, and `Derive.checks(fields)` turns its literals and numeric bounds into CHECK constraints. `References` resolves the foreign keys.
- `Sort` orders a list by field name from an allow-list, always ending in a unique column. `Page` pages it by offset with a total, or by keyset with opaque cursors.
- `ModelTree` in `@thomasfosterau/effect-orm-domain` makes a version tree from a hierarchy of annotated models.
- [Moving from effect-drizzle-ext](https://github.com/thomasfosterau/effect-orm/blob/trunk/docs/moving-from-effect-drizzle-ext.md) covers the switch.
