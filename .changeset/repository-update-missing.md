---
"@thomasfosterau/effect-orm": patch
---

`Repository.update` of a missing row fails with `NoSuchElementError` straight away, without a second `SELECT`. It could return a row inserted between the two statements as if it had been updated.
