---
"@thomasfosterau/effect-orm": minor
---

Joins take `using("key", ...)` (`JOIN ... USING (...)`) or `natural()` (`NATURAL JOIN`) in place of an `on` predicate; `using` accepts only keys the joined table shares with a table before it.
