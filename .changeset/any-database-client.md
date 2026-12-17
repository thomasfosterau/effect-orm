---
"@thomasfosterau/effect-orm": patch
---

Add `Client.AnyDatabaseClient`, the client type for a library that queries an application's tables without knowing its declaration: every database client is assignable to it, and its builders accept any table.
