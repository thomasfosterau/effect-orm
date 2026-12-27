---
"@thomasfosterau/effect-orm-domain": minor
---

- `VersionTree.views` and `OntologyTree.views` take `names`, which renames derived views by the name each would have: `names: { book_view: "current_book" }`. The new name is in the view's type. A key that names no view, and two views left with one name, throw a `VersionTreeError`.
- `VersionTree.tables` takes `root.versionConstraints`, constraints on the root version table, like `root.identityConstraints`.
