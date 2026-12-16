---
"@thomasfosterau/effect-orm-pg": patch
---

`Catalog.verify` (and `Migrator.dialect.verify`) works over `@effect/sql-pg`. It read the catalogs' `"char"` columns (`attidentity`, `attgenerated`, `contype` and the foreign-key actions) without a cast, so the binary protocol returned a NUL byte for an empty one and decoding failed. They are now read as `text`.
