# @thomasfosterau/effect-orm-model

Derives [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm) tables from annotated Effect Schemas: each field says which column it backs, and the columns, their types, CHECK constraints and foreign keys follow. It also sorts and pages lists by those columns.

```sh
npm install effect @thomasfosterau/effect-orm @thomasfosterau/effect-orm-model
```

| Module       | What it does                                                                                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Annotation` | `dbColumn` and `dbTable` annotate a model, and readers give the annotations back. Imports only `effect`, so a models package never loads the ORM.                                                                            |
| `Derive`     | `columnsWith(builders)` turns a model's fields into columns; `checks(fields)` turns its literals and numeric bounds into CHECK constraints, and `typedReferences(fields)` makes foreign keys that cover a row's id and type. |
| `References` | A registry of tables that resolves the foreign keys annotations name.                                                                                                                                                        |
| `Sort`       | Sorting by field name, from an allow-list, always ending in a unique column.                                                                                                                                                 |
| `Page`       | Offset paging with the total in the same query, and keyset paging with opaque cursors.                                                                                                                                       |

## Annotate a model

Import `Annotation` by its own path in a package that must not load the ORM. Name your own set of column kinds once:

```ts
import * as Schema from "effect/Schema";
import * as Annotation from "@thomasfosterau/effect-orm-model/Annotation";

const dbColumn = Annotation.dbColumnFor<"text" | "integer" | "timestamp" | "uuid">();

export class Article extends Schema.Class<Article>("Article")({
  title: dbColumn(Schema.NonEmptyString, { column: "title", kind: "text", notNull: true }),
  status: dbColumn(Schema.Literals(["draft", "published"]), {
    column: "status",
    kind: "text",
    notNull: true,
    default: "draft",
  }),
  words: dbColumn(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), {
    column: "word_count",
    kind: "integer",
    notNull: true,
  }),
  publishedAt: Schema.OptionFromNullOr(
    dbColumn(Schema.DateTimeUtcFromString, {
      column: "published_at",
      kind: "timestamp",
      notNull: false,
    }),
  ),
  authorId: dbColumn(Schema.String, {
    column: "author_id",
    kind: "uuid",
    notNull: true,
    references: { table: "users", column: "id", onDelete: "cascade" },
  }),
}) {}
```

Annotate last. A `.check(...)` or a brand after `dbColumn` gives a schema whose type has lost the annotation. Wrapping the annotated schema in `optional`, `optionalKey`, `NullOr`, `UndefinedOr` or `OptionFromNullOr` keeps it.

## Derive the table

The application supplies a builder per kind, so the kinds are whatever its dialect and codecs need:

```ts
import { Table } from "@thomasfosterau/effect-orm";
import { Derive, References } from "@thomasfosterau/effect-orm-model";
import { Column } from "@thomasfosterau/effect-orm-pg";

const references = References.make();
const columns = Derive.columnsWith(
  {
    text: () => Column.text(),
    integer: () => Column.integer(),
    timestamp: () => Column.timestamp(),
    uuid: () => Column.uuid(),
  },
  { resolveReference: references.resolve },
);

export const users = references.register(
  Table.make("users", { id: Column.uuid().primaryKey(), name: Column.text() }),
);

export const articles = references.register(
  Table.make(
    "articles",
    { id: Column.uuid().primaryKey(), ...columns(Article.fields) },
    Derive.checks(Article.fields),
  ),
);
// status      text NOT NULL DEFAULT 'draft'  CHECK articles_status_valid: status IN ('draft', 'published')
// word_count  integer NOT NULL               CHECK articles_word_count_non_negative: word_count >= 0
// author_id   uuid NOT NULL                  REFERENCES users (id) ON DELETE CASCADE
```

- It is the same table as one written by hand: the migrator sees no difference between them.
- Row and insert types come from the builders and the annotations. The model's own codec is for the wire; the builder's is for the database.
- Fields without an annotation are left out, so computed ones can stay in the model.
- A foreign key names its table, so its column has the referenced type but not the table. Tell `Relation` which it is: `Relation.one(articles.authorId, { to: users })`.
- `columns` takes any record of fields, such as an `effect-jsonapi` resource's `Resource.attributes(resource)`.

- `check: false` in an annotation leaves that column out of `Derive.checks`, where you write its CHECK yourself.

### Generated columns

Name what an annotation may say of a generated column as `dbColumnFor`'s second type. It is plain data, so the models package still loads no ORM, and `columnsWith`'s `generate` turns it into the expression:

```ts
// The models package.
interface Generated {
  readonly search: ReadonlyArray<string>;
}
const dbColumn = Annotation.dbColumnFor<"text" | "tsvector", Generated>();
const Page = {
  heading: dbColumn(Schema.String, { column: "page_heading", kind: "text", notNull: true }),
  search: dbColumn(Schema.String, {
    column: "search",
    kind: "tsvector",
    notNull: true,
    generated: { search: ["heading"] },
  }),
};

// The database package.
const columns = Derive.columnsWith(builders, {
  generate: ({ search }: Generated, column) =>
    sql`to_tsvector('english', ${sql.join(search.map(column), " || ' ' || ")})`,
});
```

`column` finds another field's column by key. Generated columns drop out of inserts and updates.

### References to several types

When a row may point at any of a family of types, store the type beside the id and let one foreign key cover both:

```ts
const Claim = {
  subjectId: dbColumn(Schema.String, {
    column: "subject_id",
    kind: "uuid",
    notNull: false,
    references: {
      table: "node",
      column: "id",
      typed: { column: "type", kind: "text", family: ["person", "place"] },
    },
  }),
};

const claims = Table.make("claims", columns(Claim), (t) => [
  ...Derive.checks(Claim)(t),
  ...Derive.typedReferences(Claim, { resolveReference: references.resolve })(t),
]);
// subject_id    uuid
// subject_type  text
// claims_subject_null_pair  CHECK (subject_id IS NULL) = (subject_type IS NULL)
// claims_subject_family     CHECK subject_type IN ('person', 'place')
// claims_subject_fk         FOREIGN KEY (subject_id, subject_type) REFERENCES node (id, type)
```

- The derived key is `subjectType` and is typed like any other column. `node` needs a unique constraint over `(id, type)`.
- `family` may be a function, for a list known only once every model has loaded. Without it there is no family CHECK.
- `columns` makes the two columns only, so don't leave out `typedReferences`.

When one schema can describe the row itself, `Table.fromSchema` in `effect-orm` infers each column from the schema and needs no annotations. Use this package when the model is a wire type that differs from the row, when its package can't import the ORM, or when models name their own column kinds.

## Sort and page

```ts
import { desc } from "@thomasfosterau/effect-orm";
import { Page, Sort } from "@thomasfosterau/effect-orm-model";

const articleSort = Sort.make(articles, {
  hidden: ["authorId"],
  fallback: [desc(articles.publishedAt)],
});

const list = Effect.fn(function* (
  sort: ReadonlyArray<Sort.SortKey>,
  cursor: Option.Option<string>,
) {
  const db = yield* Db;
  const keyset = Page.keyset(yield* articleSort.order(sort)); // or UnsupportedSortError
  const after = yield* Effect.transposeOption(Option.map(cursor, keyset.after)); // or InvalidCursorError
  const rows = yield* db
    .select({ id: articles.id, title: articles.title, cursor: keyset.key })
    .from(articles)
    .where(Option.getOrUndefined(after))
    .orderBy(...keyset.orderBy)
    .limit(20);
  return { rows, next: Option.map(Array.last(rows), (row) => keyset.cursor(row.cursor)) };
});
```

- Order by `keyset.orderBy`, not the order it was made from: it says where NULLs go, so SQLite and Postgres agree.
- A cursor holds the last row's sort values. It is encoded, not encrypted or signed, so don't sort by a column a caller may not read.
- Timestamps keep the microseconds Postgres stores, so rows written in one millisecond are neither repeated nor missed.
- For numbered pages, spread `Page.total` into the selection and read the rows with `Page.offset`.

## Trees

To store a hierarchy of models as root and leaf tables with their versions, declare it with effect-domain's `VersionTree.define` over annotated fields, and make the tables with `ModelTree` from [`@thomasfosterau/effect-orm-domain`](../domain/README.md). To read a tree held in one table by a parent column, use `Query.recursive` from `effect-orm`.

Coming from `effect-drizzle-ext`? See [the guide](https://github.com/thomasfosterau/effect-orm/blob/trunk/docs/moving-from-effect-drizzle-ext.md).

## License

MIT
