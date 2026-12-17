---
"@thomasfosterau/effect-orm": patch
---

Queries reuse their row decoder: a query built again for each run, with the same selection and outer joins, gets the plan and compiled decoder of the last one instead of compiling a new one, and `Table.selectSchema` returns one schema per table.
