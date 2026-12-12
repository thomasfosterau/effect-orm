# @thomasfosterau/effect-orm

An Effect-native, Drizzle-style SQL builder for [Effect 4](https://effect.website), on `effect/sql`. Define tables, group them into declared databases, and get typed queries, a client that routes over several databases and their read replicas, relations, repositories and a declarative migrator. Every query is an `Effect`, rows go through Effect Schemas, and errors are typed.

This is the dialect-neutral core. Pair it with a dialect package:

- [`@thomasfosterau/effect-orm-pg`](https://www.npmjs.com/package/@thomasfosterau/effect-orm-pg) for Postgres
- [`@thomasfosterau/effect-orm-sqlite`](https://www.npmjs.com/package/@thomasfosterau/effect-orm-sqlite) for SQLite

```sh
npm install effect @thomasfosterau/effect-orm @thomasfosterau/effect-orm-sqlite
```

```ts
import * as Effect from "effect/Effect";
import { Client, Database, Relation, Table, desc, eq, gt } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-sqlite";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().unique(),
});

const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer()
    .named("author_id")
    .references(() => users.id),
  title: Column.text(),
  views: Column.integer().default(0),
});

const app = Database.make("app", users, posts);

class Db extends Client.Service<Db>()("app/Db", [app]) {}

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

  // Relations are read off foreign keys; nested results in one query.
  const withPosts = yield* db
    .select({ ...Table.getColumns(users), posts: Relation.json(Relation.many(posts.authorId)) })
    .from(users);
});
```

## What's in it

- **Queries:** select, insert, update, delete, upsert, joins (inner, left, right, full, lateral), subqueries, CTEs (recursive too), window functions, set operations, aggregates, `CASE`/`COALESCE`/`CAST`, a portable SQL function library, typed JSON, row locks and streaming selects. Dialect-only syntax is a type error on the other dialect.
- **Declared databases and clients:** `Database.make`, `Client.Service` over several databases, read replicas with failover, automatic read-your-writes per request, transactions and `db.batch`.
- **Relations and repositories:** `Relation.one/many/through` from foreign keys, batched `Relation.load` and one-query `Relation.json`; `Repository.make` for CRUD by primary key, with soft deletes and reactive lookups; `Resolver` for batched lookups.
- **Migrations you don't hand-write:** a declarative migrator for tables, views, indexes, types, functions and triggers, with data migrations as version steps (`Database.add`), drizzle-kit takeover, migration files and the `effect-orm` CLI.
- **Effect all the way:** Schema-decoded rows, typed constraint violations, OpenTelemetry spans, Reactivity invalidation, `Model`/`SqlModel` interop.

Full documentation: [the repository README](https://github.com/thomasfosterau/effect-orm#readme).

## License

MIT
