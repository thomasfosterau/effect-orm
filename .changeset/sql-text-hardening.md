---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
---

Refuse text that could forge or escape SQL structure. Names, inlined literals and raw text (JSON path keys among them) containing a NUL character now throw when compiled, since compiled SQL marks its parameter slots with NUL. `PgHintPlan` throws on hint text containing `/*` or `*/` instead of stripping `*/` once (which `**//` survived), and `PgHintPlan.set` accepts only plain values (`64MB`, `off`, `0.5`), now written unquoted.
