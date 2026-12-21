---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

Throw a tagged `DeclarationError` (exported from the root and `./DeclarationError`) instead of a bare `Error` when a declaration or query can't be built. It is still an `Error` with the same message, so existing `instanceof Error` checks and message matches keep working.
