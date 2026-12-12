---
"@thomasfosterau/effect-orm-alchemy": minor
---

`EffectOrm.Schema` takes the declared database lazily too: `database: { module, export }` (a module path relative to the working directory, like `Drizzle.Schema`) or `database: () => import(...)`. It is loaded only when the plan resolves the resource's props, so a stack module that Workers import for their bindings no longer builds the schema at Worker startup. Also exports `loadDatabase` and `schemaProps`.
