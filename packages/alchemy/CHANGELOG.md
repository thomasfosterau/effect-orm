# @thomasfosterau/effect-orm-alchemy

## 0.4.0

### Patch Changes

- Updated dependencies [869635f]
- Updated dependencies [9d98b0b]
- Updated dependencies [afcef6f]
- Updated dependencies [d80cde0]
- Updated dependencies [4a03246]
- Updated dependencies [aea499a]
- Updated dependencies [861cbad]
- Updated dependencies [da7d9e5]
- Updated dependencies [4ef617a]
  - @thomasfosterau/effect-orm@0.4.0
  - @thomasfosterau/effect-orm-pg@0.4.0
  - @thomasfosterau/effect-orm-sqlite@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [44a422a]
- Updated dependencies [9aad330]
- Updated dependencies [fc5d19f]
- Updated dependencies [9001ede]
- Updated dependencies [ea3ce6b]
- Updated dependencies [d578233]
- Updated dependencies [27f9ec5]
- Updated dependencies [153e74a]
- Updated dependencies [25021d3]
- Updated dependencies [8f3cecb]
- Updated dependencies [b13cbf8]
- Updated dependencies [05c7c19]
- Updated dependencies [030f576]
- Updated dependencies [8d92338]
- Updated dependencies [030f576]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [01dcd9e]
- Updated dependencies [bcbc21e]
- Updated dependencies [bcbc21e]
- Updated dependencies [8d92338]
- Updated dependencies [86b282c]
- Updated dependencies [f2beadb]
- Updated dependencies [bcbc21e]
- Updated dependencies [86b282c]
- Updated dependencies [da4be63]
- Updated dependencies [9d4c51d]
- Updated dependencies [70a9eef]
- Updated dependencies [ad36a2c]
  - @thomasfosterau/effect-orm-pg@0.3.0
  - @thomasfosterau/effect-orm@0.3.0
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
