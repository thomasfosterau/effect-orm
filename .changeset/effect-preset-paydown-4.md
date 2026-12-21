---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-alchemy": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

Remove every `!` non-null assertion. A value that was assumed present is now read through a total function or a checked index. Malformed Postgres geometric text now fails to decode instead of producing `undefined` coordinates.

Leave optional keys out of objects with `definedKeys` rather than a conditional spread of an empty object; the objects built are unchanged.
