---
"@thomasfosterau/effect-orm-pg": minor
---

Row-level security: `Table.rowLevelSecurity(table, { force })` and `Policy.make(name, table, { as, for, to, using, withCheck })`, with conditions typed to the table's own columns, migrated in place (`ALTER POLICY`, `ENABLE`/`FORCE ROW LEVEL SECURITY`). `Postgres.currentSetting`, `setConfig`, `currentUser` and `sessionUser`.
