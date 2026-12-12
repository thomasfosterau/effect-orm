---
"@thomasfosterau/effect-orm": minor
---

Conflict clauses: on SQLite, `insert(...).or(action)` and `update(...).or(action)` render `INSERT OR REPLACE` / `INSERT OR IGNORE` / `UPDATE OR ...` (`abort`, `fail`, `ignore`, `replace`, `rollback`); on Postgres, an upsert's `target` may be `{ constraint: name }` (`ON CONFLICT ON CONSTRAINT`). Each is a type error on a table of the other dialect, or on a portable table.
