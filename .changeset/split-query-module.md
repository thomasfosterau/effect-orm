---
"@thomasfosterau/effect-orm": patch
---

Split the query builders into one module per statement under `internal/query/`. `Query` exports the same names and types as before; only the declaration files they come from have moved.
