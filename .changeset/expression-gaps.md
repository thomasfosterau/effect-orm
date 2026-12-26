---
"@thomasfosterau/effect-orm": minor
---

Fewer surprises when building expressions:

- `sql` takes a table: `` sql`(SELECT count(*) FROM ${posts})` `` writes its quoted, schema-qualified name (an alias or a derived source is written as its name), and the fragment counts as reading it, so the migrator creates the table first and reactive queries listen to it.
- `and`, `or` and a select's `where` leave out `undefined` conditions. `and` of none holds for every row and `or` of none for no row. An `update` or `deleteFrom` whose conditions were all `undefined` throws a `DeclarationError` instead of touching every row: use `.all()`.
- `LIMIT` and `OFFSET` numbers inside a subquery are written into the SQL instead of bound, so the same subquery in `DISTINCT ON`, `GROUP BY` and `ORDER BY` is the same expression to Postgres. A top-level query still binds them.
- `excluded` accepts primary key and foreign key columns.
- Passing something that is not an effect-orm expression to a clause throws a `DeclarationError` naming the clause, instead of overflowing the stack.
