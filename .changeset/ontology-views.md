---
"@thomasfosterau/effect-orm-domain": minor
---

`OntologyTree.views` derives an aggregate's current-version views keyed by type name, with each row typed from the type's fields: `views.leaves.Page`, `views.keyed.Page` (a row per locale) and `views.pointers`.

`VersionTree.views` accepts a level with its own `createdAt` column, such as a type with effect-domain's `Audit` fields. The view shows that column in place of version 0's timestamp.
