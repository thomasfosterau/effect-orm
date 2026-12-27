---
"@thomasfosterau/effect-orm": patch
"@thomasfosterau/effect-orm-pg": patch
"@thomasfosterau/effect-orm-sqlite": patch
"@thomasfosterau/effect-orm-planetscale": patch
---

- `Db.layer({ app: PgClient.layer({ url }) })` infers the layer's requirements when the inner layer is written in place, as it does for one bound to a `const` first. They were `any`, which hid missing services.
- The Postgres, SQLite and PlanetScale packages have no import cycles, so importing `Extensions` or `Pgvector` before `Column` no longer throws "Cannot access 'make' before initialization".
