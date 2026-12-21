---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

Name more of the object types the public API returns (such as `Migration.DefaultKinds`), so declarations say what a value holds instead of an open record. Add `Requirement.needing` and `Requirement.providing`, which mark an object built at run time as needing or providing a feature, for extension modules declared outside the package.
