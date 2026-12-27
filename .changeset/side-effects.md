---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-alchemy": patch
"@thomasfosterau/effect-orm-domain": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

The packages declare `sideEffects: false`, so bundlers drop the modules an app doesn't use. A Worker that imports its Alchemy stack for the bindings no longer loads the migrators at startup, about 90 kB less minified code.
