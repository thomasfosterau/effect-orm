---
"@thomasfosterau/effect-orm": patch
---

Batched lookups (`Resolver`, `Repository.findById`, `Relation` loads) bind their keys as one parameter when they are strings or integers: `key = ANY($1)` on Postgres and `key IN (SELECT value FROM json_each(?))` on SQLite, so every batch is the same statement whatever its size. Other keys are listed in `IN (...)` chunks of at most 100 parameters, so batches of more than 100 keys no longer fail on D1. `through` relations fetch their linked rows the same way.
