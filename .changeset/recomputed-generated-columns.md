---
"@thomasfosterau/effect-orm-pg": patch
---

Changing a generated column's expression no longer loses what is declared over the column. Postgres drops a column's indexes, statistics, constraints and comment with it, and the migrator now puts them back in the same migration. It also recreates the triggers, policies and publications that stopped the column being dropped.

A database that already lost some this way still records them as present: `effect-orm verify` lists what is missing.
