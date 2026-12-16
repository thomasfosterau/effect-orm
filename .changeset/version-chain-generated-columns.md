---
"@thomasfosterau/effect-orm-pg": patch
---

`VersionChain` no longer writes generated columns. It read them back into a node's state and then wrote them into the next version (an update, delete or restore), which Postgres refuses with "cannot insert a non-DEFAULT value into column". Generated columns on a level, its stable table or its keyed table are still read back.

`create`'s `keyed` input is typed by the keyed table's insert shape, so a generated (or defaulted) keyed column is no longer required there.
