# @thomasfosterau/effect-orm-model

## 0.10.0

### Minor Changes

- 0ad4e93: A new package, `@thomasfosterau/effect-orm-model`, derives tables from annotated Effect Schemas.

  - `Annotation.dbColumn` says which column a field backs: its name, kind, nullability, default and foreign key. The module imports only `effect`, so a models package can use it without loading the ORM.
  - `Derive.columnsWith(builders)` turns a model's fields into typed columns with the builders you supply, and `Derive.checks(fields)` turns its literals and numeric bounds into CHECK constraints. `References` resolves the foreign keys.
  - A reference may cover a family of types: `references.typed` stores the type beside the id, and `Derive.typedReferences(fields)` makes the composite foreign key and its CHECKs. `generated` marks a column the database computes, whose expression `columnsWith`'s `generate` gives. `check: false` leaves a column out of `Derive.checks`.
  - `Sort` orders a list by field name from an allow-list, always ending in a unique column. `Page` pages it by offset with a total, or by keyset with opaque cursors.
  - `ModelTree` in `@thomasfosterau/effect-orm-domain` makes a version tree from a hierarchy of annotated models.
  - [Moving from effect-drizzle-ext](https://github.com/thomasfosterau/effect-orm/blob/trunk/docs/moving-from-effect-drizzle-ext.md) covers the switch.

### Patch Changes

- Updated dependencies [5913377]
- Updated dependencies [ac7d3d8]
  - @thomasfosterau/effect-orm@0.10.0
