# effect-orm (prototype)

A Drizzle-style ORM for **Effect 4** (`effect@4.1.x`). You define tables, group them into declared databases, and get typed SQL builders and migrations. Every query is an `Effect`, rows go through Effect Schemas, and errors are typed.

```ts
import { Client, Database, Table, count, desc, eq, gt } from "@effect-orm/core";
import { Column, Migrator, layer } from "@effect-orm/sqlite";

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

// Declare a database: a name and the tables in it.
const app = Database.make("app", { users, posts });

// A client is bound to one database. Wrap it in a service to share it.
class Db extends Context.Service<Db, Client.Client<typeof app>>()("app/Db") {
  static readonly layer = Layer.effect(Db, Client.make(app)); // requires SqlClient
}

const program = Effect.gen(function* () {
  yield* Migrator.apply(app); // brings the schema up to date

  const db = yield* Db;
  const [ada] = yield* db
    .insert(users)
    .values({ name: "Ada", email: "ada@example.com" })
    .returning();

  const feed = yield* db
    .select({ title: posts.title, author: users.name })
    .from(posts)
    .innerJoin(users, eq(posts.authorId, users.id))
    .where(gt(posts.views, 10))
    .orderBy(desc(posts.views));
  // ReadonlyArray<{ readonly title: string; readonly author: string }>
});
```

The repo is a pnpm workspace that uses [Vite+](https://viteplus.dev):

```sh
vp install   # or pnpm install
vp check     # format, lint and type check, including the type tests
vp test      # 28 tests against in-memory SQLite
vp run --filter @effect-orm/sqlite example   # or: vpx packages/sqlite/examples/basic.ts
```

## Declared databases and clients

`Database.make(name, tables)` declares a database. Drizzle has no equivalent: there, a schema is just whatever tables you import. Declaring databases means a program can talk to several (app, analytics, a per-tenant database) without mixing their tables up.

`Client.make(database)` needs an `SqlClient` and returns a client whose builders are bound to it:

- **Bound.** Queries built from a client carry its connection, so they require nothing from the environment. Their type is `Effect<Rows, QueryError, never>`.
- **Limited to the database's tables.** `db.insert(events)`, `db.select().from(events)` and joins on `events` are type errors when `events` belongs to another database. The message reads "Table "events" is not part of database "app"". Aliases (`Table.alias(users, "reviewer")`) count as their table.
- **`db.transaction(effect)`** is `SqlClient.withTransaction`, so nested calls become savepoints. **`db.sql`** is the raw `effect/sql` client, for anything the builders don't cover.

## Migrations

`Migrator.apply(database)` brings a database up to its declaration. It works like this:

1. The schema state lives in a table, `_effect_orm_schema`. Each applied migration adds one row: the database's name, a JSON snapshot of its tables afterwards, the statements that ran, and the time.
2. The migrator diffs the latest snapshot for that database against `Snapshot.fromDatabase(database)` and renders the changes as SQLite DDL:
   - New tables become `CREATE TABLE`, in foreign-key dependency order.
   - New columns become `ALTER TABLE … ADD COLUMN` when SQLite allows it, i.e. the column is nullable or has a constant default, and isn't a primary key or unique.
   - Anything else is done by rebuilding the table. That covers changed or dropped columns, new unique or primary key columns, and expression defaults. A rebuild creates a copy with the new definition, copies the rows, drops the old table and renames the copy. Foreign keys are switched off during the rebuild and checked with `PRAGMA foreign_key_check` before commit.
3. Statements and the state row are written in one transaction, so a failed migration leaves both the schema and the state untouched.
4. Dropping tables or columns fails with `DestructiveMigrationError` unless you pass `{ allowDestructive: true }`. Renames are not detected: a renamed column shows up as a drop plus an add, which is the safe reading.

`Migrator.plan(database)` is the dry run: it returns the changes and the SQL without applying them. `Migrator.history(database)` lists past migrations. Each declared database has its own state, so `app` and `analytics` can share a file and migrate independently.

Snapshotting and diffing (`Snapshot` in core) are dialect-neutral. Only the rendering and the state table are in `@effect-orm/sqlite`.

## How it leans on Effect

| Piece        | What does the work                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Column types | One `Schema` codec per column. `boolean()` is `BooleanFromBit`, `timestamp()` is `DateTimeUtcFromMillis`, `json(S)` is `fromJsonString(S)`, and `custom(sqlType, codec)` covers anything else.     |
| Queries      | Builders are immutable, and a finished builder is an `Effect` (`Effectable.Class`). There is no `.execute()`: you `yield*` it, or retry, race or pipe it like any effect.                          |
| Parameters   | Encoded with the column's schema at run time, so `true` is sent as `1` and JSON as text. Bad values fail with `EncodeError`.                                                                       |
| Rows         | Decoded with a schema built from the selection. Unexpected data fails with `DecodeError`.                                                                                                          |
| Errors       | `SqlError` from `effect/sql`, with reasons like `UniqueViolation`, plus `EncodeError`, `DecodeError` and `NotFoundError` from `.one()`. Inserts without `returning` can't fail with `DecodeError`. |
| Services     | A `Client` is a plain value built by an effect that needs `SqlClient`. Wrap it in a `Context.Service` and `Layer.effect`, one per declared database.                                               |
| Tracing      | Every query runs in an `effect-orm.<operation>` span carrying `db.query.text`, and migrations run in `effect-orm.migrate`.                                                                         |

## What the types catch

All of these are asserted in `packages/sqlite/test/types.test.ts`, either with `@ts-expect-error` or with `expectTypeOf`:

- **Scope.** `where`, `orderBy`, `groupBy`, `having` and join conditions only accept expressions over tables that are already in the query.
- **Tables you forgot to join.** Selecting `posts.title` from `users` alone shows up as an unsatisfiable requirement, `TableNotInQuery<"posts">`, so the effect can't be run until you join `posts`.
- **Outer joins.** A left join makes the joined table's columns nullable. `count` stays non-null, while `sum` and `max` become nullable.
- **Self joins.** Joining the same table twice is rejected unless you use `Table.alias`.
- **Comparisons.** Values are typed against the column, and comparing columns of different types is an error.
- **Inserts and updates.** Required columns are enforced, unknown keys are rejected, and JSON columns are typed by their schema. `set` expressions must be over the updated table.
- **No accidental full-table writes.** `update().set()` and `deleteFrom()` aren't runnable until you call `.where(...)` or `.all()`.
- **Databases.** A client only accepts its own database's tables.

## Layout

```
packages/core     @effect-orm/core: dialect-neutral, depends only on effect
  src/Column.ts     ColumnBuilder and custom(sqlType, codec)
  src/Table.ts      Table.make / alias, row types, derived Schemas
  src/Expr.ts       typed expressions: eq, and, like, count, sum, sql`...`.as(schema), ...
  src/Query.ts      select / insert / update / delete builders
  src/Database.ts   Database.make declarations
  src/Client.ts     Client.make: builders bound to a connection and a database
  src/Snapshot.ts   schema snapshots and diffs for migrations
packages/sqlite   @effect-orm/sqlite: SQLite columns, DDL, migrator, driver (@effect/sql-sqlite-node)
  test/, examples/
```

## Design notes

- **Columns are NOT NULL by default**, the reverse of Drizzle. Use `.nullable()` to allow nulls.
- **Inserts and SQL defaults.** SQLite has no `DEFAULT` inside `VALUES`, so when rows in a batch provide different columns, the missing ones get their default inlined.
- **No relational query API for now.** There is no `findMany({ with })`. Joins go through the builder.
- **Concurrent migrations.** Two processes migrating the same file at once are serialised by SQLite's write lock, but the second one only sees the first one's state once it gets the lock. That's fine for a prototype. A real version would `BEGIN IMMEDIATE`.

## Next steps

1. A `@effect-orm/pg` package next to `@effect-orm/sqlite`: Postgres columns (`uuid`, `timestamptz`, `jsonb`, arrays, enums), a Postgres migrator (which can `ALTER COLUMN` in place) and tests against PGlite. The builders already render `$n` placeholders.
2. Rename hints for migrations (`Column.text().renamedFrom("old")`), and indexes and composite keys in table definitions.
3. Generated migration files, for teams that want to review SQL before it runs, using the same snapshots.
4. Prepared statements and `SqlResolver`-backed lookups, so concurrent `findById`-style queries share a batch.
5. A relational query API on top of the builder, if it turns out to be worth it.
