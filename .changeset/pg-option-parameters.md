---
"@thomasfosterau/effect-orm-pg": minor
---

`Range.infoOf` returns an `Option` of the range's info instead of `undefined` when the schema isn't a range. `Table.tablespace`'s name is an optional parameter rather than `string | undefined`. Migration: wrap callers of `infoOf` in `Option.match` (or `Option.getOrUndefined`); `tablespace` callers need no change.
