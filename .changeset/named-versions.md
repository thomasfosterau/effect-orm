---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

`Database.add` takes named versions, which list only what changed: `db.pipe(Database.add("split-name", { users }, { drops, lossy, renames, run }))`. The rest of the database carries over.

- `drops` and `lossy` declare what the version may lose, so it needs no `allowDestructive`, and anything else it would lose is still refused. `renames` renames tables and columns in place. `run` moves data between the version's expand and contract DDL.
- A database records the names of the versions it has run. Versions that two branches add no longer clash, unless they change the same object. A declaration that lacks a version the database has run fails with `DatabaseAheadError`, even if its schema was never applied there.
- `Database.add(previous, objects, step)` works as before, and named versions can follow it.
- The plan has `versions`, `undeclared` and `accepted`, and each of its steps a `name`. `DatabaseAheadError` has `versions`, and its `appliedAt` is an `Option`. The `losses` of `Migration.render` are `{ description }` objects.
- View definitions and set operations (`union`, `intersect`...) type check much faster: a schema of 200 tables and 150 views creates a quarter fewer types.
