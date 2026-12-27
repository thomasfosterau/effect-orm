---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
---

- The Postgres migrator can give a primary key, unique or exclusion constraint a name that another table gives up in the same migration, whether that table is dropped or stays. It could fail with `relation "..." already exists`. The old constraint is renamed first.
- A `Migration.TableRenderer` may have `namedConstraints`, for a dialect where such names are shared across tables.
