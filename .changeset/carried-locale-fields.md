---
"@thomasfosterau/effect-orm-domain": minor
---

`InstanceRepository` keeps a locale's field set to `Option.none()` apart from one the locale lacks, which reads as the base locale's.

`OntologyTree.make` adds a nullable `locale_fields` column to each `locale` table for this, so stored trees need a migration (one `ADD COLUMN`). Rows written before it read as they did. A tree of your own opts in with a nullable `localeFields` text array on its `locale` level.
