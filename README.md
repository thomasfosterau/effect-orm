# effect-orm (prototype)

An Effect-native take on Drizzle's schema layer for **Effect 4** (`effect@4.1.x`). You define tables and relations, and `Orm.make` generates a typed data-access API.

There is no SQL query builder. Statements are written with `effect/sql`'s own `sql` tag, rows go through Effect Schemas derived from your tables, and `SqlResolver` takes care of batching.

```ts
import { Orm, Table } from "@effect-orm/core";
import { Column, layer } from "@effect-orm/sqlite";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().unique(),
  isAdmin: Column.boolean().default(false),
  createdAt: Column.timestamp().named("created_at").defaultFn(Column.now),
});

const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer()
    .named("author_id")
    .references(() => users.id),
  title: Column.text(),
  views: Column.integer().default(0),
});

const makeDb = Orm.make(
  { users, posts },
  {
    users: (r) => ({ posts: r.many("posts", { from: "id", to: "authorId" }) }),
    posts: (r) => ({ author: r.one("users", { from: "authorId", to: "id" }) }),
  },
);

class Db extends Context.Service<Db, Effect.Success<typeof makeDb>>()("app/Db") {
  static readonly layer = Layer.effect(Db, makeDb); // requires SqlClient
}

const program = Effect.gen(function* () {
  const db = yield* Db;
  const ada = yield* db.users.insert({ name: "Ada", email: "ada@example.com" });

  const feed = yield* db.posts.findMany({
    where: { views: Orm.gt(10) },
    orderBy: { views: "desc" },
    with: { author: { with: { posts: true } } },
  });
  // ReadonlyArray<Post & { author: User & { posts: ReadonlyArray<Post> } }>

  const popular = yield* db.posts.query(
    (c, sql) => sql`SELECT * FROM ${c.$table} WHERE ${c.views} * 2 > ${5}`,
  ); // ReadonlyArray<Post>
});
```

The repo is a pnpm workspace that uses [Vite+](https://viteplus.dev):

```sh
vp install   # or pnpm install
vp check     # format, lint and type check, including the type tests
vp test      # 22 tests against in-memory SQLite
vp run --filter @effect-orm/sqlite example   # or: vpx packages/sqlite/examples/basic.ts
```

## How it leans on Effect

| Piece         | What does the work                                                                                                                                                                                                                                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Column types  | One `Schema` codec per column. `boolean()` is `BooleanFromBit`, `timestamp()` is `DateTimeUtcFromMillis`, `json(S)` is `fromJsonString(S)`, and `custom(sqlType, codec)` covers anything else.                                                                                                                                                  |
| Row mapping   | `Table.selectSchema / insertSchema / updateSchema` are `Struct`s piped through `Schema.encodeKeys`. Their Encoded side is the actual database row (`created_at`, `0/1`, JSON text), so `SELECT *` decodes directly and encoded inserts go straight into `sql.insert(...)`. `Schema.toType(Table.insertSchema(users))` validates request bodies. |
| SQL           | The `sql` tag and its helpers: `sql.insert(...).returning("*")`, `sql.update`, `sql.in`, `sql.and`, `sql.csv`, and identifiers. Dialect handling comes from the driver.                                                                                                                                                                         |
| Lookups by id | `SqlResolver.findById`. Concurrent `findById` calls collapse into a single `WHERE id IN (...)` query, and a test asserts exactly one query.                                                                                                                                                                                                     |
| Relations     | Each `with` level is one `WHERE fk IN (...)` query, with no N+1. Children are grouped by `Equal` in a `MutableHashMap`.                                                                                                                                                                                                                         |
| Errors        | The library's own types: `SqlError` (with reasons like `UniqueViolation`), `Schema.SchemaError` for bad input or bad rows, and `Cause.NoSuchElementError` from `findById`.                                                                                                                                                                      |
| Transactions  | `db.transaction(effect)` is `SqlClient.withTransaction`, so nested calls become savepoints.                                                                                                                                                                                                                                                     |
| Tracing       | Each call runs in a `<table>.<operation>` span, with the driver's spans underneath.                                                                                                                                                                                                                                                             |

## What the types catch

All of these are asserted in `test/types.test.ts`, either with `@ts-expect-error` or `expectTypeOf`:

- **Relations.** The target table must be registered. `from` must be a column of the owning table. `to` must be a column of the target with the same decoded type. A `one` over a nullable FK yields `Row | null`.
- **`with`.** Only declared relations are accepted, at any depth, and the result type nests accordingly: `many` produces `ReadonlyArray<Row>`, `one` produces `Row` or `Row | null`.
- **Filters.** Values are typed per column. `null` is only allowed on nullable columns, and operators (`Orm.gt`, `inArray`, `like`, …) are typed too. Unknown columns are rejected in `where` and `orderBy`. Fragment filters get typed column identifiers, so `c.nope` is an error.
- **Inserts.** Defaulted and nullable columns are optional, required columns are enforced, unknown keys are rejected, and JSON columns are typed by their schema.
- **Ids.** `findById` takes the primary key's type.
- **No accidental full-table writes.** `update` and `delete` require a filter, or an explicit `Orm.all`. An empty filter object is a defect at runtime.

## Layout

```
packages/core     @effect-orm/core: dialect-neutral, depends only on effect
  src/Column.ts     ColumnBuilder and custom(sqlType, codec)
  src/Table.ts      Table.make, row types, derived Schemas (encodeKeys)
  src/Relations.ts  one / many relation builders and their types
  src/Orm.ts        Orm.make: the generated repositories
packages/sqlite   @effect-orm/sqlite: SQLite columns, DDL and driver (@effect/sql-sqlite-node)
  src/Column.ts     integer, text, boolean, timestamp, json, literals, ...
  src/Ddl.ts        CREATE TABLE from definitions
  src/Client.ts     the driver layer
  test/, examples/
```

## Design notes

- **Columns are NOT NULL by default**, the reverse of Drizzle. Use `.nullable()` to allow nulls.
- **Relations are declared per owning table** as `(r) => ({ ... })`, so `from` columns autocomplete against that table.
- **Inserts and SQL defaults.** SQLite has no `DEFAULT` inside `VALUES`. Defaults the application knows about (`.default(v)`, `.defaultFn`, `null`) are filled in before encoding. Rows that still rely on SQL defaults (autoincrement, `.defaultSql`) are inserted in groups by shape.
- **Relation filters.** Nested `with` accepts `where`, `orderBy` and `with`, but not a per-parent `limit`. That needs window functions and is left for later.
- **The earlier Drizzle-style builder** (`select().from().where(eq(...))`) is in this branch's first commit, in case parts of it are worth keeping.

## Next steps

1. Per-parent `limit` on relations, plus `columns` selection, i.e. partial rows typed by `Pick`.
2. A `@effect-orm/pg` package next to `@effect-orm/sqlite`: Postgres columns (`uuid`, `timestamptz`, `jsonb`, arrays, enums) and tests against PGlite. Nothing in `Orm.ts` is SQLite-specific except the grouped insert.
3. Migrations: diff the definitions against a snapshot and generate files for `effect/sql/Migrator`.
4. Resolver-backed relation loaders, so separate `findById(..., { with })` calls also share batches.
5. Integration with `effect/sql/SqlModel` and HttpApi, e.g. deriving endpoints' payload schemas from tables.
