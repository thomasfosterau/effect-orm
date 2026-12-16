---
"@thomasfosterau/effect-orm-pg": minor
---

Custom range types: `Type.range(name, subtype, options)` (`CREATE TYPE ... AS RANGE`), with `Column.rangeOf` and `Column.multirangeOf` decoding to `Range` values that the `Postgres.range*` operators accept.
