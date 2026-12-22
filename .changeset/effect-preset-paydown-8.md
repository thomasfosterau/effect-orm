---
"@thomasfosterau/effect-orm": minor
---

`DatabaseError.fromSqlError` returns an `Option` of the violation instead of the violation or `undefined`. Replace `fromSqlError(e, dialect) ?? e` with `Option.getOrElse(fromSqlError(e, dialect), () => e)`.

`Table.primaryKey` and `Table.ofColumn` return an `Option` too.

`commentOf` returns an `Option` of the comment.

`Observability.QueryEvent`'s `collection`, `database` and `failure` are `Option`s, and `Column.SchemaRule` returns an `Option` of the column.
