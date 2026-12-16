---
"@thomasfosterau/effect-orm-pg": minor
---

Postgres range and multirange types: `Column.int4range()`, `int8range`, `numrange`, `daterange`, `tsrange`, `tstzrange` and their multiranges decode to typed `Range<T>` values (`Range.make`, `Range.empty`), and `Postgres.rangeContains`, `rangeContainedBy`, `rangeOverlaps`, `rangeAdjacent`, `rangeBefore`, `rangeAfter`, `rangeUnion`, `rangeIntersection`, `rangeDifference`, `rangeLower`, `rangeUpper`, `rangeIsEmpty` (and the other bound flags), `rangeMerge` and `range(...)` are typed by the element type.
