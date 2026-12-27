# @thomasfosterau/effect-orm-domain

## 0.9.0

### Minor Changes

- aa526d4: - `VersionTree.views` and `OntologyTree.views` take `names`, which renames derived views by the name each would have: `names: { book_view: "current_book" }`. The new name is in the view's type. A key that names no view, and two views left with one name, throw a `VersionTreeError`.
  - `VersionTree.tables` takes `root.versionConstraints`, constraints on the root version table, like `root.identityConstraints`.

### Patch Changes

- 0712bc8: The packages declare `sideEffects: false`, so bundlers drop the modules an app doesn't use. A Worker that imports its Alchemy stack for the bindings no longer loads the migrators at startup, about 90 kB less minified code.
- Updated dependencies [b478c7b]
- Updated dependencies [c13d13d]
- Updated dependencies [40904ef]
- Updated dependencies [f3b0089]
- Updated dependencies [57af631]
- Updated dependencies [3aa8e40]
- Updated dependencies [471769f]
- Updated dependencies [ec7e227]
- Updated dependencies [05f4d54]
- Updated dependencies [409a9a7]
- Updated dependencies [0712bc8]
- Updated dependencies [b10ec96]
  - @thomasfosterau/effect-orm@0.9.0
  - @thomasfosterau/effect-orm-pg@0.9.0

## 0.8.0

### Minor Changes

- 6c580a9: `InstanceRepository` keeps a locale's field set to `Option.none()` apart from one the locale lacks, which reads as the base locale's.

  `OntologyTree.make` adds a nullable `locale_fields` column to each `locale` table for this, so stored trees need a migration (one `ADD COLUMN`). Rows written before it read as they did. A tree of your own opts in with a nullable `localeFields` text array on its `locale` level.

- 6c580a9: `OntologyTree.views` derives an aggregate's current-version views keyed by type name, with each row typed from the type's fields: `views.leaves.Page`, `views.keyed.Page` (a row per locale) and `views.pointers`.

  `VersionTree.views` accepts a level with its own `createdAt` column, such as a type with effect-domain's `Audit` fields. The view shows that column in place of version 0's timestamp.

### Patch Changes

- Updated dependencies [ec763df]
- Updated dependencies [7d85eae]
- Updated dependencies [afd85f7]
- Updated dependencies [f4605fb]
- Updated dependencies [3bd0cf0]
- Updated dependencies [08387c2]
- Updated dependencies [e762b9e]
- Updated dependencies [05bd798]
- Updated dependencies [18b0966]
- Updated dependencies [e770735]
- Updated dependencies [1d689c1]
- Updated dependencies [8d194b7]
- Updated dependencies [fc43179]
- Updated dependencies [7d516d8]
- Updated dependencies [6c580a9]
- Updated dependencies [54f16f2]
  - @thomasfosterau/effect-orm@0.8.0
  - @thomasfosterau/effect-orm-pg@0.8.0

## 0.7.0

### Minor Changes

- 958e89c: Store effect-domain aggregates on version trees. `OntologyTree.make` derives the tree and tables of an aggregate, a leaf per type, and `InstanceRepository.layer` is its `Repository` and `History` over them. `VersionChain` gains `save` (a whole state in one version, moving the node to a lower leaf when the type is refined), `stable`, `log` and `versionAt`. Needs `@thomasfosterau/effect-domain` 0.2.0.

### Patch Changes

- Updated dependencies [8791c57]
- Updated dependencies [91e1ae4]
- Updated dependencies [aa101ad]
- Updated dependencies [ec7b4ec]
- Updated dependencies [5af687b]
  - @thomasfosterau/effect-orm@0.7.0
  - @thomasfosterau/effect-orm-pg@0.7.0

## 0.6.0

### Minor Changes

- 5140c27: Rename a column's foreign key constraint in place when only its name changes. `VersionTree.tables` also accepts a typed actor column builder, including references and referential actions, while preserving the existing string column-name option.

### Patch Changes

- Updated dependencies [5140c27]
  - @thomasfosterau/effect-orm-pg@0.6.0
  - @thomasfosterau/effect-orm@0.6.0

## 0.5.0

### Minor Changes

- d6ecfc2: **Breaking:** `VersionTree` and `VersionChain` move out of `@thomasfosterau/effect-orm-pg` into a new package, `@thomasfosterau/effect-orm-domain`, the adapter for [effect-domain](https://github.com/thomasfosterau/effect-domain). Import them from `@thomasfosterau/effect-orm-domain` instead of `Pg.VersionTree` and `Pg.VersionChain`, and add `@thomasfosterau/effect-domain` (a peer). The tree's model is now effect-domain's `VersionTree`: `define` checks the same declarations with the same messages, but throws effect-domain's `DeclarationError` rather than `VersionTreeError`, and a `Level`'s `parent` and `keyed` are `Option`s. `tables`, `views`, `group` and every `VersionChain` operation are unchanged.

### Patch Changes

- Updated dependencies [d116671]
- Updated dependencies [d6ecfc2]
  - @thomasfosterau/effect-orm@0.5.0
  - @thomasfosterau/effect-orm-pg@0.5.0
