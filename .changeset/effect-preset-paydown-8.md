---
"@thomasfosterau/effect-orm": minor
"@thomasfosterau/effect-orm-pg": minor
"@thomasfosterau/effect-orm-planetscale": minor
---

`DatabaseError.fromSqlError` returns an `Option` of the violation instead of the violation or `undefined`. Replace `fromSqlError(e, dialect) ?? e` with `Option.getOrElse(fromSqlError(e, dialect), () => e)`.

`Table.primaryKey` and `Table.ofColumn` return an `Option` too.

`commentOf` returns an `Option` of the comment.

`Observability.QueryEvent`'s `collection`, `database` and `failure` are `Option`s, and `Column.SchemaRule` returns an `Option` of the column.

In `@thomasfosterau/effect-orm-pg`, `Interval.parse` and `Interval.toDuration`, `Roaringbitmap.deserialize` and `Composite.parseRow` return `Option`s, and `Composite.parseRow` / `formatRow` give and take each field as an `Option` (`none` for NULL).

In `@thomasfosterau/effect-orm-planetscale`, `QueryTags.invalid` returns an `Option` of the reason.

`Table.partitioning` and `Table.partitionOfTable` (Postgres) return `Option`s.

`Migration.Renderer`'s `comment` takes the comment as an `Option` (`none` clears it).

`Column.ColumnConfig`'s `name`, `defaultValue`, `defaultSql`, `defaultFn`, `references` and `generated` are optional members: a column without one leaves the key out rather than holding `undefined`.
