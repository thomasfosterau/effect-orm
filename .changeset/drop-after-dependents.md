---
"@thomasfosterau/effect-orm": patch
---

The migrator drops a removed object after the changes to the objects that used it. Dropping a table together with the columns or constraints that reference it, or an enum together with the last column of its type, no longer fails on Postgres with "other objects depend on it".
