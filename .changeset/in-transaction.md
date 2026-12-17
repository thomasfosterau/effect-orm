---
"@thomasfosterau/effect-orm": patch
---

Add `inTransaction` to database clients: whether the current fiber is already inside a transaction on that database, so code that may run inside a caller's transaction (a library's store, for example) can pass transaction options only when it opens the outermost one.
