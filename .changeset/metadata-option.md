---
"@thomasfosterau/effect-orm": minor
---

More of the metadata API gives absent values as `Option`s instead of `undefined`:

- `Snapshot.primaryKeyOf(table)` returns `Option<{ name: Option<string>; columns }>`: `Option.none()` for a table without a primary key, and `name` is `Option.none()` when the key has no declared name.
- `Relation`'s `AnyRelation.junction` is an `Option`: `Option.some({ table, sourceKey, targetKey })` for a relation made with `Relation.through`, `Option.none()` otherwise.
- An `Index.Key`'s `opclass`, `order`, `nulls` and `collation` are `Option`s. The `Index.key(expr)` builder methods are unchanged.

To migrate, read these with `Option.match` or `Option.getOrUndefined`, or test them with `Option.isSome`.
