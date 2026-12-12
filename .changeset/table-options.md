---
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

Table options: Postgres `Table.unlogged`, `Table.storage` (storage parameters), `Table.tablespace`, `Table.inherits` and partitions (`Table.partitionOf(table, parent, bound)` with range, list, hash and default bounds), and SQLite `Table.strict` and `Table.withoutRowid`. Each makes the table one of its dialect (a table of the other dialect is a type error). The Postgres migrator changes them in place (`SET LOGGED`, `SET (...)`/`RESET (...)`, `SET TABLESPACE`, `INHERIT`/`NO INHERIT`, `DETACH`/`ATTACH PARTITION`), and the SQLite migrator rebuilds the table.
