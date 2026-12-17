---
"@thomasfosterau/effect-orm-pg": patch
---

`Postgres.withSettings`, `Pgvector.withSearch` and `Pgvectorscale.withSearch` set all their parameters in one `SELECT set_config(...), set_config(...)` statement instead of one round trip each. They are still local to the transaction.
