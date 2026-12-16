---
"@thomasfosterau/effect-orm": minor
---

Nested selections: `select({ author: { id: users.id, name: users.name } })` nests rows to any depth (fields keep their own nullability on outer joins). `db.count(table, where?)` and `countOf(table, where?)`, a count usable as a (correlated) expression.
