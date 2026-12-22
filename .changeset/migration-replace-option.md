---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

`Migration.KindRenderer.replace` and `TypedKindRenderer.replace` now return `Option.Option<ReadonlyArray<string>>` instead of `ReadonlyArray<string> | undefined`.

To migrate a custom kind renderer, return `Option.some(statements)` to change the object in place, or `Option.none()` where you returned `undefined`, which drops and recreates the object and its dependents. The built-in Postgres and SQLite renderers behave the same as before.
