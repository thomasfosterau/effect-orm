# Moving from effect-drizzle-ext

[`@thomasfosterau/effect-drizzle-ext`](https://www.npmjs.com/package/@thomasfosterau/effect-drizzle-ext) derives Drizzle tables from annotated models. `@thomasfosterau/effect-orm-model` does the same for Effect ORM, with the same annotations. Move the models first, then the tables; the database itself doesn't change.

## Models

Import from `effect-orm-model/Annotation`, which imports only `effect`, and rename `pg` to `kind`:

```diff
-import { dbColumnFor } from "@thomasfosterau/effect-drizzle-ext/Annotation";
+import { dbColumnFor } from "@thomasfosterau/effect-orm-model/Annotation";

 const dbColumn = dbColumnFor<"text" | "integer">();

 const Article = Schema.Struct({
-  title: dbColumn(Schema.NonEmptyString, { column: "title", pg: "text", notNull: true }),
+  title: dbColumn(Schema.NonEmptyString, { column: "title", kind: "text", notNull: true }),
 });
```

`default`, `references` and `checkName` are unchanged, and so are `dbTable`, `dbTableFor`, `readDbTable` and `numericBounds`.

## Tables

| effect-drizzle-ext                                       | Effect ORM                                                                                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `deriveColumnsWith(builders, options).fromFields(f)`     | `Derive.columnsWith(builders, options)(f)`. A builder takes no name, and makes a `NOT NULL` column: `text: () => Column.text()` |
| `deriveFieldCheckConstraints(f, "articles")`             | `Derive.checks(f)`, which also covers literals. `Derive.boundChecks(f)` for the bounds alone                                    |
| `enumCheck(name, t.status, statuses)`                    | Part of `Derive.checks`, when the field is `Schema.Literals(statuses)`. Keep an old name with the annotation's `checkName`      |
| `makeReferenceRegistry()`                                | `References.make()`                                                                                                             |
| `deriveResourceColumnsWith(...)` for a JSON:API resource | `columns(Resource.attributes(resource))`, and `Derive.checks(Resource.attributes(resource))`                                    |
| `sortableColumnsFor`, `resolveSortOrder`                 | `Sort.make(table, { hidden, fields, fallback }).order(sort)`                                                                    |
| `chronologicalOrder`                                     | `fallback: [desc(table.timestamp)]`                                                                                             |
| `totalCountColumn`, `pageOf`, `boundedPagination`        | `Page.total`, `Page.offset`, `Page.offsetFields`                                                                                |
| `cursor` from `./Compile`                                | `Page.keyset(order)`. Cursors made by one aren't read by the other                                                              |
| `combineFilters(a, b)`                                   | `and(a, b)`, which leaves out `undefined`                                                                                       |
| `defineTree`, `makeTreeTables`, `makeTreeViews`          | effect-domain's `VersionTree.define`, then `ModelTree.make`, `VersionTree.tables` and `VersionTree.views` ([below](#trees))     |
| `classifyErrors`, `catchUniqueViolation`                 | Writes already fail with [typed violations](../README.md#constraint-violations)                                                 |
| `./Search`, `./PostGis`                                  | `Search` and `Postgis` in `@thomasfosterau/effect-orm-pg`                                                                       |

`Sort` has no built-in hidden or renamed columns. Name the ones you relied on: `hidden: ["action", "schemaVersion", "timestamp"]` and `fields: { updatedAt: table.timestamp }`.

## Trees

Declare the tree in the models package with effect-domain, which imports no ORM either:

```ts
import * as VersionTree from "@thomasfosterau/effect-domain/VersionTree";
import * as Annotation from "@thomasfosterau/effect-orm-model/Annotation";

export const works = VersionTree.define(
  {
    work: { columns: { title: Work.fields.title } },
    book: { parent: "work", leaf: { pages: Book.fields.pages } },
  },
  { columnName: Annotation.columnName },
);
```

and make its tables in the database package:

```ts
import { ModelTree, VersionTree } from "@thomasfosterau/effect-orm-domain";

const tree = ModelTree.make(works, { builders, resolveReference: references.resolve });
const tables = VersionTree.tables(tree, {
  levels: { book: { constraints: Derive.checks({ pages: Book.fields.pages }) } },
});
```

A level has one parent: `defineTree`'s levels with several have no equivalent.

## Check that nothing changed

The derived declaration should describe the database you already have. `effect-orm baseline` takes over a drizzle-kit folder and lists any difference between the two ([Taking over from drizzle-kit](../README.md#taking-over-from-drizzle-kit)). It compares CHECK expressions by name only, so read those yourself.
