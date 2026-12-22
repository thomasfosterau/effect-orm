---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-alchemy": minor
---

Migration folder results use `Option` for what may be absent. `MigrationFiles.generate`'s `written` and `MigrationFiles.baseline`'s `written` and `comparison` are now `Option`s (`none` when nothing was written), and `InvalidSnapshotError.cause` is an `Option` of the `SchemaError` (`none` when the file isn't JSON). To migrate, replace `if (result.written)` with `Option.isSome(result.written)` and read `result.written.value`, or use `Option.getOrElse`.
