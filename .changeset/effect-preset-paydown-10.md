---
"@thomasfosterau/effect-orm": minor
---

Constraint names and actions are `Option`s. In `Table.getConfig`, `UniqueConfig.name` and `ForeignKeyConfig.name`, `onDelete` and `onUpdate` are now `Option`s, as are the `name` of primary key, unique, foreign key and exclusion constraints, a foreign key's `onDelete` / `onUpdate` and an exclusion constraint's `where`. A check constraint's `name` stays a string. To migrate, read them with `Option.getOrUndefined(config.name)` or match on them; the builders (`Constraint.unique("name")`, `.references(..., { onDelete })`) take the same arguments as before.
