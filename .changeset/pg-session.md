---
"@thomasfosterau/effect-orm-pg": minor
---

`Pg.Session`: `set` / `show` / `reset` for configuration parameters (`SET [LOCAL]`), `setRole` / `resetRole`, `lockTable` (`LOCK TABLE ... IN <mode> MODE [NOWAIT]`), and advisory locks (`advisoryXactLock`, `tryAdvisoryXactLock`, `advisoryLock`, `tryAdvisoryLock`, `advisoryUnlock`, `advisoryUnlockAll`, each shared or exclusive).
