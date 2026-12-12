---
"@thomasfosterau/effect-orm": minor
---

`Query.recursive` takes Postgres `search` (`SEARCH DEPTH|BREADTH FIRST BY ... SET seq`) and `cycle` (`CYCLE ... SET mark USING path`) options; the columns they add are typed on the CTE, and the options are a type error on SQLite tables.
