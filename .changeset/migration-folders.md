---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-alchemy": minor
---

- `MigrationFiles.generate({ name })` and `effect-orm generate --name <name>` put what a migration does in its folder's name: `{timestamp}_{database}_{name}`.
- `MigrationFiles.applyFolder(out, { ledger: true })` records applied migrations in `__alchemy_migrations`, the table Alchemy keeps, and runs only the new ones. It fails with `LedgerMismatchError`, before running anything, when an applied migration was edited or removed, or a new one sorts before it.
- Taking over a drizzle-kit folder no longer needs a merge migration when unmerged branches changed different things. When they conflict, the error names what both changed.
