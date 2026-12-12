---
"@thomasfosterau/effect-orm-sqlite": patch
---

`Migrator` no longer imports `@effect/sql-sqlite-node`, so it loads on Cloudflare Workers and other runtimes without `node:sqlite`. It still loads a database's extensions first when the client is `@effect/sql-sqlite-node`'s `SqliteClient`.
