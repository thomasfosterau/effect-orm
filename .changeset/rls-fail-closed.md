---
"@thomasfosterau/effect-orm-pg": minor
---

Row-level security fails closed by default.

- `Postgres.setConfig(name, value)` now sets the parameter for the current transaction (`set_config(..., true)`, as `SET LOCAL`). A session-level setting outlives the request on a pooled connection, so the next request to borrow it could run as the previous user. Pass `{ session: true }` for the old behaviour; the `local` option is gone (`{ local: true }` is now the default, so drop it).
- New `Postgres.withSettings(effect, { "app.user": userId })` runs `effect` in a transaction with the settings set for that transaction only: the way to tell policies who is asking.
- `Policy.make` throws when its table is not wrapped in `Table.rowLevelSecurity`, instead of creating a policy that never applies.
- `Table.rowLevelSecurity(table)` now forces row-level security (`FORCE ROW LEVEL SECURITY`), so the table's owner is held to its policies too. On the next migration, tables declared without `force` get `ALTER TABLE ... FORCE ROW LEVEL SECURITY`. To keep the owner bypassing the policies, declare `Table.rowLevelSecurity(table, { force: false })`.
