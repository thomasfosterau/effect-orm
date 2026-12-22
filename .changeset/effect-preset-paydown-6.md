---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-alchemy": patch
---

Name untyped dictionaries once, in `internal/row` (`Row` for a driver's row, `UnknownFields` for an object from outside), instead of writing `Record<string, unknown>` at each site. `Database.Objects` is now a record of tables and schema objects (`Declarable`) rather than of any object, which is what `Database.make` already accepted.
