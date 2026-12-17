---
"@thomasfosterau/effect-orm-pg": minor
---

`Statistics.make` (`CREATE STATISTICS` over typed columns and expressions), `Publication.make` (`CREATE PUBLICATION`, with typed per-table column lists and row filters) and `EventTrigger.make` (`CREATE EVENT TRIGGER`). The migrator changes statistics targets, publication tables and actions, and event trigger enablement in place.
