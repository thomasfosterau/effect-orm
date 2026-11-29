# effect-orm (prototype)

A Drizzle-shaped ORM built from Effect's own parts. It targets **Effect 4** (`effect@4.1.x`), where `effect/sql` is part of core.

```ts
const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().unique(),
  isAdmin: Column.boolean().default(false),
  createdAt: Column.timestamp().named("created_at").defaultFn(Column.now)
})

const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id").references(() => users.id),
  title: Column.text(),
  tags: Column.json(Schema.Array(Schema.String)).default([])
})

const program = Effect.gen(function*() {
  const [ada] = yield* insert(users).values({ name: "Ada", email: "ada@example.com" }).returning()

  const feed = yield* select({ title: posts.title, author: users.name })
    .from(posts)
    .leftJoin(users, eq(posts.authorId, users.id))
    .where(gt(posts.views, 0))
  //    ^? ReadonlyArray<{ readonly title: string; readonly author: string | null }>
})

program.pipe(
  Effect.provide(Database.layer().pipe(Layer.provide(SqliteClient.layer({ filename: "app.db" }))))
)
```

`npm run check` type checks everything, including the type tests. `npm test` runs them against in-memory SQLite. `npm run example` runs `examples/basic.ts`.

## What Effect brings

| Concern | Drizzle | Here |
| --- | --- | --- |
| Column types | Hand-written TS types plus mappers | One Effect `Schema` codec per column. `Type` is what your code sees, `Encoded` is what the driver stores. `boolean()` is `BooleanFromBit`, `timestamp()` is `DateTimeUtcFromMillis`, `json(S)` is `fromJsonString(S)`, `custom(sqlType, anyCodec)` covers everything else. |
| Validation | `drizzle-zod` | `Table.selectSchema / insertSchema / updateSchema` derive real Effect Schemas from the table, with the encoded side included. |
| Running a query | `await` a thenable | Every finished builder **is an `Effect`** (`Effectable.Class`), so you `yield*` it, or retry, time out, race or trace it like any other effect. |
| Errors | Thrown | Typed and precise: `SqlError` (with structured reasons such as `UniqueViolation`), `EncodeError` when a parameter fails its column schema, `DecodeError` when a row doesn't match, `NotFoundError` from `.one()`. An insert without `returning` can't fail with `DecodeError`, and the types say so. |
| Connection | A `db` object you pass around | A `Database` service in context, layered on `SqlClient`, so any `effect/sql` driver works and the database shows up in each effect's `R`. |
| Transactions | `db.transaction(tx => …)` | `Database.transaction(effect)`, which delegates to `SqlClient.withTransaction`. Nested calls become savepoints, and you get no `tx` handle to thread through. |
| Tracing | n/a | Each query runs in an `effect-orm.<op>` span annotated with `db.query.text`. |

## Type-level guarantees

All of these are asserted in `test/types.test.ts` using `@ts-expect-error` and `expectTypeOf`:

- **Scoping.** `where`, `orderBy`, `groupBy`, `having` and join conditions accept only expressions over tables already in the query. Every `Expr<T, Tables>` carries the set of tables it references.
- **Selecting from a table that isn't joined.** `select({ title: posts.title }).from(users)` still builds, because Drizzle's select-first order means TypeScript can't know the joins yet. Its requirements become `Database | TableNotInQuery<"posts">`, which nothing can provide, so the query can't run until you join `posts`.
- **Outer-join nullability.** `leftJoin` makes the joined table's fields `T | null`, and a whole-table field becomes `Row | null`. Aggregates opt out: `count` stays `number`, and `sum` is `number | null` because SQL says so.
- **Self joins** need `Table.alias(users, "reviewer")`. Joining the same table twice fails with a readable message.
- **Operands.** `eq(users.name, 1)` and `eq(posts.status, "archived")` are rejected (status is a `literals([...])` column), and so is comparing columns of different types.
- **Inserts.** Nullable and defaulted columns are optional, unknown keys are rejected, and JSON columns are typed by their schema.
- **Foreign keys.** `.references(() => users.id)` must point at a column with the same decoded type.
- **No accidental full-table writes.** `update(t).set(...)` and `deleteFrom(t)` aren't effects until you call `.where(...)` or an explicit `.all()`.
- **`returning({...})`** only accepts columns of the table being written.

## Layout

```
src/Column.ts    column builders (SQLite storage classes) over Schema codecs
src/Table.ts     Table.make / alias, row types, derived Schemas
src/Expr.ts      typed expression AST, operators, aggregates, sql`` tag
src/Query.ts     select / insert / update / deleteFrom builders (Effects)
src/Database.ts  Database service, layer, transaction, typed errors, execution
src/Dialect.ts   SQL rendering (sqlite + postgres placeholders)
src/Ddl.ts       CREATE TABLE from definitions
```

## Design choices worth arguing about

- **Columns are NOT NULL by default**, the reverse of Drizzle. Use `.nullable()` to allow nulls. It's the safer default when the type is derived.
- **Parameters are encoded at execution time**, inside the effect, rather than while the query is built. Building stays pure, and encoding failures land in the error channel as `EncodeError`.
- **Selected columns are aliased by position** (`c0`, `c1`, …) and reshaped before decoding. That keeps nested and joined selections unambiguous, and it makes left-join nulls detectable per table.
- **SQLite has no `DEFAULT` inside `VALUES`.** A multi-row insert where only some rows set a column fills the gaps from the column's typed default or its SQL default, or with `NULL`.
- **The `TableNotInQuery` requirement trick** keeps Drizzle's `select(...).from(...)` order. The alternative is Kysely's `selectFrom(t).select(...)`, which can reject the mistake at the call site with a nicer error. It would be cheap to offer both.

## Not done yet (natural next steps)

1. **Relational queries.** A `relations()` DSL with `findMany({ with: { posts: true } })` that compiles to JSON aggregation, decoded by composed Schemas.
2. **A Postgres column set** (`pg-core`: `uuid`, `timestamptz`, `jsonb`, arrays, enums) and a test run against PGlite. The dialect layer is in place, and only SQLite columns exist today.
3. **Migrations.** Diff table definitions against a snapshot to generate files for `effect/sql/Migrator`.
4. **Subqueries and CTEs** as typed `Expr`s, `exists`, `union`, window functions.
5. **Prepared or cached statements**, plus streaming selects via `SqlClient` streams.
6. **Model integration.** Bridge to `effect/sql/SqlModel` and `SqlResolver` for request batching (N+1-free `findById`).
