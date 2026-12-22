# @thomasfosterau/effect-orm-domain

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
