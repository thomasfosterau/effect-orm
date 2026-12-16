---
"@thomasfosterau/effect-orm-pg": minor
---

Server-side cursors: `Cursor.stream(query, { batchSize })` streams a built query with `DECLARE` / `FETCH`, and `Cursor.open(query, { scroll })` gives a scoped cursor with `fetch` and `move`, rows decoded like the query's.
