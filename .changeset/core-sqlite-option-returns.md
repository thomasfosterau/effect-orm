---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Absent values are `Option`s in two more public signatures.

- `Dialect.beginTransaction` returns an `Option.Option<string>`: `Option.none()` where the driver's own `BEGIN` should run. `TransactionOptions.isolationLevel` no longer accepts `undefined`; leave the key out instead.
- A SQLite `Extension`'s `library()` returns an `Option.Option<Load>`, `Option.none()` for a built-in extension. Read the path with `Option.getOrUndefined(extension.library())?.path`.
