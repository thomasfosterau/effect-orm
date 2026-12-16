---
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-sqlite": minor
---

More column types. Postgres: `interval` (as an `Interval`, or a `Duration` with `{ mode: "duration" }`), `time`, `timetz`, `localTimestamp`, `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `money` (`BigDecimal`), `bit`, `varbit`, `xml`, and the geometric types `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` (new `Interval` and `Geometric` modules). SQLite: `blob` (`Uint8Array`).
