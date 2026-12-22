---
"@thomasfosterau/effect-orm": minor
---

`Column.fromSchemaWith`'s dialect rule is now an `Option<SchemaRule>`: pass `Option.some(rule)`, or `Option.none()` for the portable mapping alone (what `Column.fromSchema` does).
