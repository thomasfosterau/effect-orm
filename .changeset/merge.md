---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

Postgres `MERGE`: `db.mergeInto(table).using(source, on)` with `whenMatched`, `whenNotMatched` and `whenNotMatchedBySource` clauses (update, insert, delete or do nothing), each typed to the tables it may read, and `returning` with `Postgres.mergeAction()`. A MERGE on a SQLite or portable table is a type error.
