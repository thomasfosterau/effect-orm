# @thomasfosterau/effect-orm-model

Schema-annotated models for [`@thomasfosterau/effect-orm`](https://www.npmjs.com/package/@thomasfosterau/effect-orm): annotate an Effect `Schema` field with the column it lives in, and derive the column builders, the `CHECK` constraints its numeric bounds imply, and a [`VersionTree`](https://www.npmjs.com/package/@thomasfosterau/effect-orm-pg) declaration from a tree of models. It also has the list-endpoint helpers a JSON:API server needs: sort allow-lists, totally ordered `ORDER BY`s and paging.

```sh
npm install effect @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg @thomasfosterau/effect-orm-model
```

```ts
import { Table } from "@thomasfosterau/effect-orm";
import { Column } from "@thomasfosterau/effect-orm-pg";
import { dbColumn } from "@thomasfosterau/effect-orm-model/Annotation";
import {
  deriveColumnsWith,
  deriveFieldCheckConstraints,
} from "@thomasfosterau/effect-orm-model/Derive";
import * as Schema from "effect/Schema";

const fields = {
  title: dbColumn(Schema.String, { column: "title", pg: "text", notNull: true }),
  year: dbColumn(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 2100 })), {
    column: "year",
    pg: "integer",
    notNull: false,
  }),
};

const derive = deriveColumnsWith({ text: () => Column.text(), integer: () => Column.integer() });
const books = Table.make(
  "books",
  { id: Column.integer().primaryKey(), ...derive.fromFields(fields) },
  deriveFieldCheckConstraints(fields, "books"), // books_year_range: "year" IS NULL OR "year" BETWEEN 1000 AND 2100
);
```

| Module          | What it does                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `Annotation`    | `dbColumn` / `dbTable` annotations, numeric bounds, and `defineTree` for a tree of models          |
| `Derive`        | Column builders from annotations through your builder registry; `CHECK` constraints from bounds    |
| `JsonApi`       | The same over `@thomasfosterau/effect-jsonapi` resources, and `defineResourceTree` (optional peer) |
| `JsonApiDerive` | Column and `CHECK` derivation over resources                                                       |
| `Tree`          | `versionTreeSpec`: a checked model tree as a `VersionTree.define` declaration                      |
| `References`    | A registry that resolves annotated foreign keys lazily, by table name                              |
| `Sort`          | A relation's sortable columns, and a `?sort=` resolved to an `ORDER BY` closed on `id`             |
| `Paging`        | `count(*) OVER ()` for the total beside a page, `Page`, bounded `limit` / `offset` schemas         |
| `Update`        | Tri-state update sets (absent, `null`, value) and insert values from a decoded input               |

`JsonApi` and `JsonApiDerive` need `@thomasfosterau/effect-jsonapi`; the root export leaves them out.
