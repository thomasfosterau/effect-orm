---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

The package roots now load on Cloudflare Workers (D1, Hyperdrive) without `nodejs_compat`.

- **Breaking:** `@thomasfosterau/effect-orm-sqlite` no longer exports `layer`, `SqliteClient` or `Config` from its root. Import them from `@thomasfosterau/effect-orm-sqlite/Client`. `@effect/sql-sqlite-node` is now an optional peer dependency: install it to use `/Client`.
- **Breaking:** `MigrationFiles.sha256` hashes with Web Crypto and returns an `Effect<string>`, so `MigrationFiles` (and the pg root, through `DrizzleKit`) no longer imports `node:crypto`.
- `SqliteVec` no longer imports `node:module`; `SqliteVec.loadablePath` finds the `sqlite-vec` package through `process.getBuiltinModule` when it is called.
- `@effect/platform-node` is now an optional peer dependency of `@thomasfosterau/effect-orm`, needed only by the `effect-orm` command.
