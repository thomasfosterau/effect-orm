---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
---

`MigrationFiles.applyFolder(out)` runs a migration folder against a fresh database, for test databases. effect-orm-pg's new `Testing` module runs a test in a transaction that always rolls back (`rolledBack`, retrying connect failures), checks a failing write inside a savepoint (`attempt`), and tells a connect failure from a test's own error (`isRetryableConnectFailure`).
