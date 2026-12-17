---
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm": patch
---

Add `Channel.subscribe`, which succeeds once `LISTEN` has registered, so a notification sent after it is never missed. Migration history and step rows take their `applied_at` from Effect's `Clock` instead of `Date.now()`.
