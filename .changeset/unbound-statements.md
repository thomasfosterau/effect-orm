---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": patch
---

Statements from `Query.unbound` (and view definitions) are no longer typed as runnable: running one requires `Query.UnboundQuery`, which nothing provides. They still render with `toSQL(dialect)`, embed in function and trigger bodies, and serve as subqueries. `SelectQuery`, `CompoundQuery`, `InsertQuery`, `UpdateQuery`, `DeleteQuery` and `ReturningQuery` take a new trailing type parameter for this.

A subquery (`.as(alias)`, `Query.recursive`, a data-modifying CTE) now records the tables it reads instead of the client that built it, so a query over it runs on the calling client, on the database that has those tables. Before, it ran on the client the subquery was built from, and one built from `Query.unbound` failed at run time.
