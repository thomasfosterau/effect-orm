---
"@thomasfosterau/effect-orm": patch
---

Fix three rendering bugs found by new property tests. A `-0` literal now keeps its sign (`-0.0`). SQLite JSON paths escape a backslash in a quoted key, which SQLite read as an escape. A JSON path with a key SQLite can't address (one holding `"`) fails only when compiled for SQLite, so the same expression works on Postgres.
