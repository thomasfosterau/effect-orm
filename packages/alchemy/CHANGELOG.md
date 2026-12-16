# @thomasfosterau/effect-orm-alchemy

## 0.3.0

### Patch Changes

- Updated dependencies [cd84ca3]
- Updated dependencies [08d8278]
- Updated dependencies [4f57152]
- Updated dependencies [1b9a679]
- Updated dependencies [179f38e]
- Updated dependencies [aa83ff8]
- Updated dependencies [92e7802]
- Updated dependencies [389a9c5]
- Updated dependencies [ec9692c]
- Updated dependencies [0ee5dfd]
  - @thomasfosterau/effect-orm@0.3.0
  - @thomasfosterau/effect-orm-pg@0.3.0
  - @thomasfosterau/effect-orm-sqlite@0.3.0

## 0.2.0

### Minor Changes

- 5e0f10a: `EffectOrm.Schema` takes the declared database lazily too: `database: { module, export }` (a module path relative to the working directory, like `Drizzle.Schema`) or `database: () => import(...)`. It is loaded only when the plan resolves the resource's props, so a stack module that Workers import for their bindings no longer builds the schema at Worker startup. Also exports `loadDatabase` and `schemaProps`.

### Patch Changes

- Updated dependencies [57a3c6a]
- Updated dependencies [f957d22]
- Updated dependencies [927a50b]
- Updated dependencies [4de5cdc]
  - @thomasfosterau/effect-orm@0.2.0
  - @thomasfosterau/effect-orm-pg@0.2.0
  - @thomasfosterau/effect-orm-sqlite@0.2.0

## 0.1.0

### Minor Changes

- 91900be: First release: an Effect-native, Drizzle-style SQL builder on `effect/sql`, with declared databases, typed queries for Postgres and SQLite, relations, repositories, a declarative migrator, and Alchemy and PlanetScale integrations.

### Patch Changes

- Updated dependencies [60b18ac]
- Updated dependencies [91900be]
- Updated dependencies [5fc7c05]
- Updated dependencies [ec0a685]
- Updated dependencies [b873a64]
- Updated dependencies [14d2696]
- Updated dependencies [0ed6589]
- Updated dependencies [a680187]
- Updated dependencies [0a51de0]
- Updated dependencies [a34044c]
- Updated dependencies [3d923f4]
- Updated dependencies [9401028]
- Updated dependencies [2bf5f31]
  - @thomasfosterau/effect-orm@0.1.0
  - @thomasfosterau/effect-orm-pg@0.1.0
  - @thomasfosterau/effect-orm-sqlite@0.1.0
