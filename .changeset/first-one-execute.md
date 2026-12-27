---
"@thomasfosterau/effect-orm": minor
---

- `returning()` writes have `.first()` (an `Option` of the first row) and `.one()` (the row, or `Cause.NoSuchElementError`), as selects do.
- `db.execute(statement, schema)` runs a raw `sql` fragment on the primary, in the current transaction, and decodes its rows with `schema`; without a schema it discards them. Its spans and metrics have the operation `EXECUTE`.
