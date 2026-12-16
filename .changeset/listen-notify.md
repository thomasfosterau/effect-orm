---
"@thomasfosterau/effect-orm-pg": minor
---

`LISTEN` / `NOTIFY` with typed payloads: `Channel.json`, `Channel.text` and `Channel.make` declare a channel, `Channel.notify` sends (on commit inside a transaction) and `Channel.listen` is a `Stream` of decoded payloads.
