---
"@thomasfosterau/effect-orm-domain": minor
---

Store effect-domain aggregates on version trees. `OntologyTree.make` derives the tree and tables of an aggregate, a leaf per type, and `InstanceRepository.layer` is its `Repository` and `History` over them. `VersionChain` gains `save` (a whole state in one version, moving the node to a lower leaf when the type is refined), `stable`, `log` and `versionAt`. Needs `@thomasfosterau/effect-domain` 0.2.0.
