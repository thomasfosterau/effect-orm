---
"@thomasfosterau/effect-orm": minor
---

`effect-orm check --base origin/trunk` compares a declared database with the one on another branch, for databases migrated with `apply`. It needs no database and no migration files.

- It fails when a version the base has was removed, reordered or edited, when a change can lose data that no new version declares (`drops`, `lossy`), and when the dialect can't make a change.
- It prints the SQL each new version runs, and marks drops, renames and new required columns, which can break the app version still deployed.
- `VersionCheck.check({ renderer, base, database })` in `@thomasfosterau/effect-orm/VersionCheck` is the same comparison for two declarations you already have.
