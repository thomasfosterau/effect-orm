---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-alchemy": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

Optional members of options objects (`OrderOptions.nulls`, a window's `partitionBy`, `orderBy` and `frame`, and the like) are `readonly x?: T`, without `| undefined`. With `exactOptionalPropertyTypes` on, leave a key out rather than passing `undefined`.
