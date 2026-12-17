---
"@thomasfosterau/effect-orm": patch
---

The portable `Column.timestamp()` decodes epoch milliseconds, `bigint`s and ISO text without first trying to read a `Date`, about four times faster on SQLite, and `Column.boolean()` reads `0`/`1` and `0n`/`1n` in one step. Both encode as before.
