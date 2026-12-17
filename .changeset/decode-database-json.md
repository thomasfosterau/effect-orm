---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": patch
---

JSON read back from the database is decoded with Schema, so a malformed or unexpected payload fails with a typed error instead of a defect or a wrongly typed value. `Migrator.history` fails with `StateError` on a bad state row. `Wal2json.changes` and `peek` decode each change and fail with `Wal2json.ChangeDecodeError`, naming the change; the change types are now schemas. `Explain.fromJson` returns an `Effect` that fails with a `SchemaError`, and `Explain.explain` and `Hypopg.explain` can fail with one. Geopoly polygons and composite `json`/`jsonb` fields fail to decode rather than throwing.
