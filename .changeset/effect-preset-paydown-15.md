---
"@thomasfosterau/effect-orm": minor
---

`Dialect.qualifiedName` and `Dialect.quoteQualified` take the namespace as an `Option<string>`: pass `Option.some("core")`, or `Option.none()` for an unqualified name (`Option.fromUndefinedOr(table.namespace)` from an optional field).
