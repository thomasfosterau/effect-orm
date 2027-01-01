# effect-orm (prototype)

A Drizzle-style ORM for **Effect 4** (`effect@4.2.x`). You define tables (and views, indexes, types, functions, triggers), group them into declared databases, and get typed SQL builders, a client that routes over several databases and their read replicas, and migrations. Every query is an `Effect`, rows go through Effect Schemas, and errors are typed.

```ts
import { Client, Database, Table, count, desc, eq, gt } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-sqlite";
import { layer } from "@thomasfosterau/effect-orm-sqlite/Client";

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

// Declare a database: a name and the objects in it.
const app = Database.make("app", users, posts);

// A client service over the declared databases. Db.layerFromEnv uses the SqlClient in the environment.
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
  // ReadonlyArray<{ readonly title: string; readonly author: string }>
});
```

The repo is a pnpm workspace that uses [Vite+](https://viteplus.dev). Install the `vp` CLI once (`curl -fsSL https://vite.plus | bash`); it runs the Node.js version in `.node-version` and the pnpm version in `packageManager`, so you don't need either installed yourself:

```sh
vp install   # pnpm install, with the pinned pnpm
vp check     # format, lint and type check, including the type tests
vp test      # unit and integration tests against in-memory SQLite and PGlite (in-process Postgres)
POSTGRES_URL=postgres://postgres:postgres@localhost:5432/postgres vp test   # ...and a real Postgres server
vp run --filter @thomasfosterau/effect-orm-sqlite example   # or: vpx packages/sqlite/examples/basic.ts
vp run ci    # everything CI runs that needs no database server: check, build, type budget, audit, tests with coverage
```

## Declared databases

`Database.make(name, ...objects)` declares a database: its tables, plus views, indexes, extensions and whatever else it holds. Each object is known by its own name. Drizzle has no equivalent: there, a schema is just whatever tables you import. With declared databases, one program can talk to several databases (app, analytics, one per tenant) without mixing their tables up, and each one migrates on its own.

```ts
const app = Database.make("app", users, posts, popularPosts, postsByAuthor, touchPosts);
const analytics = Database.make("analytics", events);
```

A large database is easier to declare in groups, one per domain, like Effect's `HttpApiGroup` and `RpcGroup`. Groups are flattened, so they cost nothing at run time:

```ts
export const auth = Database.group(users, sessions, sessionsByUser);
export const geo = Database.group(Postgis.extension, places, placesByLocation);
const app = Database.make("app", auth, geo, billing);
```

A record also works, e.g. a module of tables: `Database.make("app", schema)` after `import * as schema from "./schema.ts"`.

## Clients: several databases, read replicas

`Client.Service` declares a client service over one or more databases, and `Db.layer` says how to reach each one, keyed by database name (a missing or unknown name is a type error):

```ts
class Db extends Client.Service<Db>()("app/Db", [app, analytics]) {}

const DbLive = Db.layer({
  app: {
    primary: PgClient.layer({ url: primaryUrl }),
    replicas: [PgClient.layer({ url: replicaUrl1 }), PgClient.layer({ url: replicaUrl2 })],
  },
  analytics: PgClient.layer({ url: analyticsUrl }), // primary only
});
// Db.layerFromEnv: every database on the SqlClient already in the environment

const program = Effect.gen(function* () {
  const db = yield* Db;
  yield* db.select().from(users); // app, on a replica
  yield* db.insert(events).values({ name: "signup" }); // analytics, on its primary
  yield* db.select().from(users).primary(); // app, on the primary
  yield* db.app.transaction(effect); // per-database operations
});
```

A database can't have the name of a client member, such as `select`, `count` or `batch`: making the client fails.

`Client.make(...)` with `Client.connect(database, { primary, replicas })` builds the same client as a plain value, from effects instead of layers, and `Client.make(app)` on its own uses the `SqlClient` from the environment. A library that queries an application's tables without knowing its declaration takes a `Client.AnyDatabaseClient`: every database client is one, and its builders accept any table.

- **Routing by table.** Each query runs on the database that declares its `FROM` (or `INSERT`/`UPDATE`/`DELETE`) table. Joins have to stay inside that database. A table that no database declares is a type error. So is a table declared in two databases (say, per-tenant copies); address those through `db.<name>`.
- **One client with `effect/sql`.** `Db.layer` also provides `SqlClient.SqlClient`: the first (default) database's primary, the very client the builders use. So `sql.withTransaction(...)` from the environment covers builder queries on that database, and `db.app.sql` is the same client. A transaction on any other `SqlClient`, such as another database's or one you built yourself, does not cover builder queries: use `db.<name>.transaction`. (With `Client.make` and an explicit `primary`, the environment's `SqlClient` is a different client, so the same caveat applies.)
- **Read replicas.** Reads go to the replicas, round robin. A replica that fails to connect sits out for `Client.ReplicaRetryAfter` (10 seconds by default), and the read that hit it runs again on the next replica, or on the primary when none is left. Writes, including `RETURNING` queries, go to the primary, and so does every read inside a transaction on that database, and every read under `.primary()` or `Client.primary(effect)` (`Db.primary`).
- **Read your writes.** Inside a request, once you write a table, later reads of that table go to the primary, so a request always sees its own writes while other tables keep reading from replicas. Add `Client.middleware` (`Db.middleware`) to an `HttpRouter` app to make every HTTP request one, or wrap any effect in `Client.request(effect)` (`Db.request`). Forked fibers share their request. Tracking is per table and covers the builders' writes; raw SQL through `db.sql` is not tracked. Outside a request, writes are not tracked.
- **Bound.** Queries carry their connection, so their type is `Effect<Rows, QueryError, never>`.
- **With a single database,** the client is also that database's client: `db.sql` is the raw `effect/sql` client, and `db.transaction(effect)` is `withTransaction`, so nested calls become savepoints. `db.transaction(effect, { isolationLevel: "serializable" })` sets the isolation level and access mode (Postgres) or locking behavior (SQLite) in its `BEGIN`; retry serialization failures by retrying the outermost transaction (see its doc comment). Only the outermost transaction takes options; `db.inTransaction` tells code that may run inside a caller's transaction, such as a library's store, whether to pass them. `db.batch([...queries])` runs builder queries as one atomic `sql.batch`, in one round trip on Postgres, libSQL and D1.

## Batched lookups

`Resolver` wraps `effect/sql`'s `SqlResolver` for tables, so concurrent lookups by key share one query instead of N queries:

```ts
import { desc, Resolver } from "@thomasfosterau/effect-orm";

const userById = Resolver.findById(db, users); // by primary key
const userByEmail = Resolver.findBy(db, users, users.email); // by a unique column
const postsByAuthor = Resolver.grouped(db, posts, posts.authorId, { orderBy: [desc(posts.id)] });

// One query for all the users, then one for all their posts.
const program = Effect.gen(function* () {
  const authors = yield* Effect.forEach(ids, userById.execute, { concurrency: "unbounded" });
  return yield* Effect.forEach(authors, (a) => postsByAuthor.execute(a.id), {
    concurrency: "unbounded",
  });
});
```

- `execute(id)` fails with `Cause.NoSuchElementError` when there is no row; `executeOption(id)` returns an `Option`. `grouped(...).execute(key)` returns `[]` for a key with no rows.
- Lookups are plain builder queries, so they route like any other read: to the table's database, to a replica outside transactions, and to the primary inside one or under `Client.primary` or after the request wrote the table. Lookups in different transactions or requests, or with different `Client.primary` settings, are never batched together.
- Repeated keys are fetched once. `batchSize` (default 1000) caps the keys in one batch.
- String and integer keys are bound as one parameter whatever their number (`key = ANY($1)` on Postgres, `key IN (SELECT value FROM json_each(?))` on SQLite), so every batch is the same statement. Other keys (dates, bytes, integers beyond 2^53) are listed in `IN (...)` chunks that stay within D1's 100 bound parameters.
- Make a resolver once and share it: each one batches only its own lookups. `.resolver` is the underlying `RequestResolver`, e.g. for `RequestResolver.withCache`.

## Relations

A foreign key is the relation: there is no separate declaration. Use the column from either side, name the relation where you load it, and load it onto rows you already have. Each relation, and each level of nesting, is one batched query (through `Resolver`, so it joins transactions and reads where other queries would):

```ts
import { asc, Relation } from "@thomasfosterau/effect-orm";

// Relation values: define them once (next to your tables) and reuse them.
export const authorOf = Relation.one(posts.authorId); // a post's author (an `Option` if the key is nullable)
export const postsOf = Relation.many(posts.authorId, { orderBy: [asc(posts.id)] }); // a user's posts
export const tagsOf = Relation.through(postTags.postId, postTags.tagId); // a post's tags, via a junction table
export const commentsOf = Relation.many(comments.postId);

const program = Effect.gen(function* () {
  // Fetch one row's related rows.
  const adasPosts = yield* Relation.fetch(db, postsOf, ada); // ReadonlyArray<Post>
  const author = yield* Relation.fetch(db, authorOf, adasPosts[0]); // User
  console.log(`${author.name} wrote ${adasPosts.length} posts`);

  // Or attach them to rows, nested: one query per relation and level.
  const user = yield* Users.findById(1).pipe(
    Relation.load(db, { posts: postsOf.with({ comments: commentsOf, tags: tagsOf }) }),
  );
  for (const post of user.posts) {
    console.log(
      post.title,
      post.tags.map((t) => t.label),
      post.comments.length,
    );
  }

  const feed = yield* db
    .select()
    .from(posts)
    .limit(20)
    .pipe(Relation.load(db, { author: authorOf }));
  feed.map((p) => `${p.title} by ${p.author.name}`);

  // Or join on a foreign key.
  const titles = yield* db
    .select({ title: posts.title, author: users.name })
    .from(posts)
    .innerJoin(users, Relation.on(posts.authorId)); // ON posts.author_id = users.id
});
```

- `fetch` takes one parent row or an array of them. Concurrent fetches of the same relation value share one query, so `Effect.forEach(users, (u) => Relation.fetch(db, postsOf, u), { concurrency: "unbounded" })` is one `SELECT ... WHERE author_id = ANY($1)`.
- `load` takes an effect of a row, an array of rows or an `Option` (from `findByIdOption`). The rows must be whole rows of the relation's source table; anything else, a column that isn't a foreign key, or a target table the client doesn't route to, is a type error.
- `.references(() => users.id)` now carries the referenced column in its type, which is how `one`/`many` know both tables. A self-reference needs its usual annotation (`(): AnyColumn => emps.id`), which hides the table, so pass it: `Relation.one(emps.managerId, { to: emps })`, `Relation.many(emps.managerId, { from: emps })`.
- `Relation.json(relation)` gives a relation's value as an expression instead: nested results in the same query, however deep, as a correlated subquery that builds JSON (`jsonb_agg` / `json_group_array`) and decodes with the related tables' column schemas.

  ```ts
  const users_ =
    yield *
    db
      .select({ ...Table.getColumns(users), posts: Relation.json(postsOf.with({ tags: tagsOf })) })
      .from(users); // one query: { id, name, posts: ReadonlyArray<Post & { tags: ReadonlyArray<Tag> }> }
  ```

  Values pass through JSON on the way, so a column JSON can't hold (a SQLite blob) fails, and a Postgres `bigint` past 2^53 loses precision; use `load` for those.

## Postgres schemas

Tables, views, enums, domains and functions can live in a Postgres schema other than `public`:

```ts
import { PgSchema } from "@thomasfosterau/effect-orm-pg";

const core = PgSchema.make("core");
const nodeKind = core.enum("node_kind", ["block", "inline"]);
const nodes = core.table("nodes", {
  id: Column.integer().primaryKey(),
  kind: Column.enumOf(nodeKind),
});
const blocks = core.view("blocks", (q) =>
  q.select({ id: nodes.id }).from(nodes).where(eq(nodes.kind, "block")),
);
```

- Queries and DDL qualify every name (`"core"."nodes"`). Indexes and triggers live in their table's schema.
- The migrator creates a schema before anything in it, declared on the database or not. Declaring it (`Database.make("app", { core, nodes })`) also creates it while it is empty. A schema nothing uses any more is dropped, without `CASCADE`.
- Tables with the same name in different schemas can share a database. To join two of them in one query, alias one with `Table.alias`, because columns are qualified by table name.
- SQLite has no schemas and refuses them.

## Generated columns

`.generatedAlwaysAs(expression, { mode })` makes a column the database computes (`STORED` by default, `"virtual"` on SQLite and Postgres 18+). It drops out of `Table.Insert`, `Table.Update`, `insertSchema` and `updateSchema`. A thunk can use the table's own columns; annotate its return type to break the cycle:

```ts
const docs = Table.make("docs", {
  title: Column.text(),
  search: Column.custom("tsvector", Schema.String).generatedAlwaysAs(
    (): Expr<unknown, string> => sql`to_tsvector('english', ${docs.title})`,
  ),
});
```

When the expression changes, the migrator drops the column and adds it back, recomputed. A column that stops being generated keeps its values (`DROP EXPRESSION`).

## Identity columns and sequences (Postgres)

`.identity()` makes a Postgres identity column: `GENERATED BY DEFAULT AS IDENTITY`, optional on insert. With `always: true` it is `GENERATED ALWAYS`, which the database always assigns, so the column drops out of `Table.Insert` and `Table.Update`. The other options set its sequence. Unlike `autoIncrement()`, it does not make the column the primary key.

```ts
const orderNo = Sequence.make("order_no", { start: 1000, increment: 10 });

const orders = Table.make("orders", {
  id: Column.bigint().identity({ always: true }).primaryKey(),
  no: Column.bigint().defaultSql(Sequence.nextvalDefault(orderNo)),
});

db.select({ next: Postgres.nextval(orderNo) }).from(Postgres.generateSeries("one", 1, 1));
```

`Sequence.nextvalDefault` makes the table depend on the sequence, so the migrator creates it first. The migrator alters sequences and identities in place (`ALTER SEQUENCE`, `SET GENERATED`, `ADD`/`DROP IDENTITY`). `Postgres.currval`, `setval` and `lastval` read and move a sequence in queries.

## Comments

`comment(object, text)` comments a table, view, sequence, function or any other schema object, and `.comment(text)` a column. The migrator writes `COMMENT ON` after creating the object and changes or clears it in place (`undefined` clears it). SQLite keeps no comments, so there they are left out and changing one changes nothing.

```ts
const books = comment(
  Table.make("books", {
    id: Column.integer().primaryKey(),
    title: Column.text().comment("As printed on the cover"),
  }),
  "One row per edition",
);
```

## Table options

Each dialect's `Table` module sets the options of that dialect's `CREATE TABLE`. An option makes the table one of its dialect, and passing a table of the other dialect is a type error. The migrator creates the table with the option and changes it on a table that exists.

```ts
// Postgres
const cache = Pg.Table.storage(Pg.Table.unlogged(Pg.Table.make("cache", { ... })), {
  fillfactor: 70,
  autovacuum_enabled: false,
});
const capitals = Pg.Table.inherits(Pg.Table.make("capitals", { ... }), [cities]);

// SQLite
const tags = Sqlite.Table.withoutRowid(Sqlite.Table.strict(Sqlite.Table.make("tags", { ... })));
```

- `unlogged(table)` (Postgres) skips the write-ahead log. Changed in place with `SET LOGGED` / `SET UNLOGGED`.
- `storage(table, { fillfactor, autovacuum_*, toast.* ... })` (Postgres) sets the `WITH (...)` storage parameters, changed with `SET (...)` / `RESET (...)`.
- `tablespace(table, name)` (Postgres) puts the table in a tablespace you created, moved with `SET TABLESPACE`.
- `inherits(table, parents)` (Postgres) declares table inheritance. Declare the parents' columns on the child too. The parents are created first, and the migrator changes the list with `INHERIT` / `NO INHERIT`.
- `partitionBy(table, method, keys)` (Postgres) declares a partitioned table, and `partitionOf(table, parent, bound)` one of its partitions: `{ from, to }` (with `Table.minValue` / `maxValue`), `{ in }`, `{ modulus, remainder }` or `"default"`. A partition declares the parent's columns with no keys or constraints; the migrator makes column changes on the parent only, and detaches and attaches a partition whose bound changes.
- `strict(table)` and `withoutRowid(table)` (SQLite). A strict table's column types are written as the type their affinity gives (`INTEGER`, `REAL`, `TEXT`, `BLOB`, or `ANY`). Changing either rebuilds the table.

## Row-level security (Postgres)

`Table.rowLevelSecurity(table)` turns on row-level security, and `Policy.make` declares a policy whose `using` and `withCheck` conditions are typed to that table's columns (another table's column is a type error):

```ts
const notes = Table.rowLevelSecurity(
  Table.make("notes", { id: Column.integer(), owner: Column.text() }),
);
const author = Role.make("author");
const me = Postgres.currentSetting("app.user");

const app = Database.make("app", {
  notes,
  author,
  own: Policy.make("own_notes", notes, {
    to: [author],
    using: (t) => eq(t.owner, me),
    withCheck: (t) => eq(t.owner, me),
  }),
});
```

Policies are `permissive` unless `as: "restrictive"`, and apply to `for: "all"` commands unless narrowed. `Policy.make` throws for a table without `Table.rowLevelSecurity`, where a policy would never apply. Row-level security holds the table's owner to the policies too (`FORCE ROW LEVEL SECURITY`), since the migrator and often the application connect as the owner; `Table.rowLevelSecurity(table, { force: false })` lets the owner bypass them. The migrator alters a policy's roles and conditions in place, and recreates it when its command or kind changes.

Set what the policies read for one transaction, never for the session: a pooled connection keeps a session setting for whichever request borrows it next. `Postgres.withSettings(effect, { "app.user": userId })` runs `effect` in a transaction with the settings `SET LOCAL`, and `Postgres.setConfig` is transaction-scoped unless `{ session: true }`.

## Session settings and locks (Postgres)

`Session` runs session statements on the current connection: `set(name, value, { local })` / `show` / `reset` for configuration parameters (built-in or custom, like the `app.user` a row-level security policy reads), `setRole` / `resetRole`, `lockTable(tables, mode, { nowait })`, and advisory locks (`advisoryXactLock`, `tryAdvisoryXactLock`, `advisoryLock` / `advisoryUnlock`, shared or exclusive, keyed by a number, a pair or a string). A pool may run statements outside a transaction on different connections, so use them inside `db.transaction`:

```ts
db.transaction(
  Effect.gen(function* () {
    yield* Session.set("app.user", userId, { local: true });
    yield* Session.advisoryXactLock(["invoice", accountId].join(":"));
    // ...
  }),
);
```

## Statistics, publications and event triggers (Postgres)

`Statistics.make(name, table, keys, { kinds, target })` declares extended statistics over a table's columns or expressions, so the planner estimates filters on several columns well. `Publication.make(name, { tables, publish })` declares a publication for logical replication: `tables` is `"all"` or a list, where `Publication.table(t, { columns, where })` narrows a table to some columns and rows (typed to that table, Postgres 15+). `EventTrigger.make(name, { on, execute, tags, enabled })` runs a function returning `event_trigger` on DDL.

```ts
const cityZip = Statistics.make("addresses_city_zip", addresses, [addresses.city, addresses.zip], {
  kinds: ["ndistinct", "dependencies"],
});
const orders = Publication.make("orders_pub", {
  tables: [Publication.table(orderLines, { where: (t) => gt(t.quantity, 0) })],
  publish: ["insert", "update"],
});
```

The migrator changes a statistics target, a publication's tables and actions, and whether an event trigger is enabled in place, and recreates them for anything else.

## Collations

`.collate(name)` sets a column's collation, and `collate(expr, name)` (both dialects) compares or sorts one expression by another: `asc(collate(users.name, "C"))` on Postgres, `"NOCASE"` or `"BINARY"` on SQLite. On Postgres, `Collation.make(name, { provider: "icu", locale, deterministic })` (or `Collation.copy(name, "C")`) declares a collation; columns and expressions that use the object make the migrator create it first. The migrator changes a column's collation in place.

## Composite types

On Postgres, `Composite.make(name, { street: Column.text(), postcode: Column.integer().nullable() })` declares a composite type (`CREATE TYPE ... AS (...)`), and `Column.compositeOf(type)` a column of it, which reads and writes a plain object typed by the fields. `Composite.value(type, v)` passes one as a parameter, for comparisons. The migrator adds and drops fields in place (`ALTER TYPE ... ADD / DROP ATTRIBUTE ... CASCADE`); Postgres refuses to retype a field that a column uses, so that needs a hand-written migration.

`Type.range(name, subtype, { subtypeDiff, canonical, collation })` declares a range type (`CREATE TYPE ... AS RANGE`) over `integer`, `bigint`, `numeric`, `date`, `timestamp`, `timestamptz` or `double precision`. `Column.rangeOf(type)` and `Column.multirangeOf(type)` read and write `Range` values like the built-in ranges, and the `Postgres.range*` operators take them.

## Array columns

`.array()` makes a Postgres array of any column type; call it again for more dimensions. `arrayContains` (`@>`), `arrayContained` (`<@`) and `arrayOverlaps` (`&&`) compare an array column with another array. SQLite has no arrays and refuses them. `Postgres.array(a, b)` builds one (`ARRAY[a, b]`), `Postgres.at(tags, 1)` reads an element (from 1; NULL past the end) and `Postgres.slice(tags, 2, 3)` a slice. `arrayLength`, `cardinality`, `arrayPosition`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayRemove` and `arrayToString` are typed by the array's element type.

Range columns (`int4range`, `int8range`, `numrange`, `daterange`, `tsrange`, `tstzrange`, and their multiranges from Postgres 14) decode to `Range<T>` values: `"empty"` or `{ lower, upper, bounds: "[)" }`, where `null` is an unbounded side, and multiranges to arrays of them. `Range.make(lower, upper, bounds?)` builds one. The range operators and functions are in `Postgres`, typed by the element type: `rangeContains` (`@>`, an element, range or multirange), `rangeContainedBy`, `rangeOverlaps`, `rangeAdjacent`, `rangeBefore`, `rangeAfter`, `rangeUnion`, `rangeIntersection`, `rangeDifference`, `rangeLower`, `rangeUpper`, `rangeIsEmpty`, `rangeMerge`, and `range("int4range", lower, upper, bounds)` to build one in SQL.

```ts
const during = Pg.Column.tstzrange();
db.select().from(bookings).where(Postgres.rangeContains(bookings.during, DateTime.nowUnsafe()));
db.update(rooms)
  .set({ seats: Range.make(1, 10, "[]") })
  .where(eq(rooms.id, id));
```

```ts
const plants = Table.make("plants", {
  id: Column.integer().primaryKey(),
  synonyms: Column.text().array().default([]),
  grid: Column.integer().array().array().nullable(),
});

db.select()
  .from(plants)
  .where(arrayOverlaps(plants.synonyms, ["basil", "tulsi"]));
```

## Indexes

`Index.make(name, table, keys, options)` takes columns or expressions as keys. `Index.key(expr)` adds an operator class and ordering, and the options add `unique`, `where`, `using` and `with`:

```ts
Index.make("posts_recent_idx", posts, [Index.key(posts.createdAt).desc().nullsLast()]);
Index.make("nodes_title_trgm_idx", nodes, [Index.key(nodes.title).op("gin_trgm_ops")], {
  using: "gin",
});
Index.make("nodes_embedding_idx", nodes, [Index.key(nodes.embedding).op("vector_cosine_ops")], {
  using: "hnsw",
  with: { m: 16, ef_construction: 64 },
});
Index.make("works_search_idx", works, [sql`to_tsvector('english', ${works.title})`], {
  using: "gin",
});
```

Expression keys are written in parentheses. `Index.key(expr).collate(name)` orders a key by a collation (both dialects). `include: [cols]` adds `INCLUDE` columns, and `nullsNotDistinct: true` lets a unique index hold one NULL (Postgres 15+). `using`, `with`, `include`, `nullsNotDistinct`, operator classes and `NULLS FIRST/LAST` are Postgres only.

Postgres builds an index without blocking writes only with `CREATE INDEX CONCURRENTLY`, which cannot run in the migration's transaction. Declare the index `{ concurrently: true }` and build it first with `Pg.Index.buildConcurrently(index)`. The migration then creates it `IF NOT EXISTS`, which does nothing:

```ts
const byAuthor = Index.make("posts_author_idx", posts, [posts.authorId], { concurrently: true });
yield * Pg.Index.buildConcurrently(byAuthor);
yield * Migrator.apply(app);
```

Materialized views (`MaterializedView.make`, typed like `View.make`) take indexes too, and are recreated with them when a table they read changes. `MaterializedView.refresh(view, { concurrently })` refreshes one.

## Views

`View.make(name, (q) => query)` declares a view, typed from its query. Its columns are named by the selection's keys. `naming` derives their SQL names instead, as `sqlTable.naming` does for a table, and `named(expr, name)` names one column, which wins over `naming`. Queries keep using the keys:

```ts
const bookStats = View.make(
  "book_stats",
  (q) =>
    q
      .select({
        bookId: books.id, // book_id
        topRating: named(max(reviews.rating), "best"), // best
      })
      .from(books)
      .innerJoin(reviews, eq(reviews.bookId, books.id))
      .groupBy(books.id),
  { naming: "snake_case" }, // or (key) => ...
);
db.select({ top: bookStats.topRating }).from(bookStats);
```

`View.inline(view, alias)` reads a view's query as a subquery, `FROM (SELECT ...) AS "s"`, or a CTE through `db.with`. The database needs the tables the view reads, not the view. Inlining a materialized view computes it afresh.

```ts
const s = View.inline(bookStats, "s");
db.select({ title: books.title, top: s.topRating })
  .from(books)
  .innerJoin(s, eq(s.bookId, books.id));
```

## Constraints

Columns take `.primaryKey()`, `.unique()` and `.references(() => col, { onDelete, onUpdate, name })`. Everything else goes in `Table.make`'s third argument, which returns the table's constraints:

```ts
import { Constraint, gte, sql } from "@thomasfosterau/effect-orm";

const noteVersions = Table.make(
  "note_versions",
  {
    noteId: Column.integer().named("note_id"),
    version: Column.integer(),
    slug: Column.text().nullable(),
    words: Column.integer().default(0),
  },
  (t) => [
    Constraint.primaryKey({ columns: [t.noteId, t.version] }),
    Constraint.unique("note_versions_slug_key").on(t.noteId, t.slug).nullsNotDistinct(),
    Constraint.check("note_versions_words_check", gte(t.words, 0)),
    Constraint.foreignKey({
      columns: [t.noteId],
      foreignColumns: [notes.id],
      onDelete: "cascade",
      onUpdate: "cascade",
    }),
  ],
);
```

- The callback runs on first use, so it can name tables declared further down.
- Constraints may only use the table's own columns, and a foreign key's `foreignColumns` must match its `columns` type for type. Both are compile errors.
- Unnamed constraints get Postgres's names: `<table>_pkey`, `<table>_<columns>_key`, `<table>_<columns>_fkey`. A check needs a name.
- `Table.primaryKeyColumns(table)` gives the key's columns, composite or not.
- `nullsNotDistinct` needs Postgres 15 or later; SQLite refuses it.
- `Constraint.exclude(name?, "gist").on([t.room, "="], [t.during, "&&"]).where(cond)` is a Postgres exclusion constraint: no two rows match on every element.
- `.deferrable({ initiallyDeferred })` defers a foreign key (both dialects), or a primary key, unique or exclusion constraint (Postgres), to the end of the statement or the commit.
- `.notValid()` (Postgres, checks and foreign keys) adds the constraint without checking existing rows; drop it later and the migrator runs `VALIDATE CONSTRAINT` instead of recreating it.
- `.onConflict("replace" | "ignore" | ...)` (SQLite, primary keys and unique constraints) sets what a write that breaks it does.
- Each of these is a type error on a table of the other dialect, or a portable one.

## Reactive queries

Builder writes invalidate effect's `Reactivity` keys, and `.reactive()` on a select returns a `Stream` that re-runs the query when a table it reads changes:

```ts
const titles = db.select({ title: posts.title }).from(posts).reactive();
// Stream<ReadonlyArray<{ title: string }>, QueryError>: the rows now, then after every write to posts

yield * db.insert(posts).values({ authorId: 1, title: "Hello" }); // titles re-runs
```

- **Keys.** A write invalidates its table's SQL name (`"posts"`). When it pins primary key values (`where(eq(posts.id, 1))`, `inArray(posts.id, ids)`, or an insert that gives the ids), it invalidates `{ posts: [1] }`, which also fires row keys like `"posts:1"`. A select listens to the tables it reads, including the tables behind a view; pass `.reactive({ keys: ["posts:1"] })` to listen to one row (only writes that pin that id fire it).
- **Transactions.** Writes inside `db.transaction` invalidate after the outermost commit, and not at all if it, or the savepoint they ran in, rolls back.
- **Replicas.** Re-runs read from the primary, so they see the write that triggered them.
- **Which `Reactivity`.** The one in `Client.make`'s environment, so `Reactivity.invalidate` and `sql.reactive` on the same service work with the builders. Without one, clients over the same primary `SqlClient` share a private one.
- `.reactiveMailbox()` gives the results as a scoped `Queue` instead of a `Stream`.

## Functions and triggers

Postgres functions are declared in two layers. The declaration is `CREATE FUNCTION` without a language: typed arguments and return type (column builders), volatility, `strict`, `security`, `parallel`, `cost`, `set`. The body is pluggable: `Function.sql(...)` for a SQL function, `Plpgsql.block(...)` for PL/pgSQL. A typed function is callable in queries, with named arguments.

```ts
import { Column, Function, Plpgsql, Trigger } from "@thomasfosterau/effect-orm-pg";
const q = Query.unbound; // query builders bound to no database, for bodies

const slugify = Function.make(
  "slugify",
  { args: { input: Column.text() }, returns: Column.text(), volatility: "immutable", strict: true },
  ({ input }) =>
    Function.sql(sql`lower(regexp_replace(${input}, '[^a-z0-9]+', '-', 'g'))`.as(Schema.String)),
);
db.select({ slug: slugify({ input: posts.title }) }).from(posts); // Expr<string, "posts">

const reserve = Function.make(
  "reserve",
  {
    args: { item: Column.integer(), wanted: Column.integer().default(1) },
    returns: Column.integer(),
  },
  ({ item, wanted }) =>
    Plpgsql.block({ declare: { quantity: Column.integer().nullable() } }, ({ quantity }) => [
      Plpgsql.into(
        q.select({ quantity: stock.quantity }).from(stock).where(eq(stock.itemId, item)),
        { quantity },
      ),
      Plpgsql.if(isNull(quantity), [
        Plpgsql.raise.exception`no stock for item ${item}`.with({ errcode: "P0002" }),
      ]).elsif(lt(quantity, wanted), [Plpgsql.return(0)]),
      q
        .update(stock)
        .set({ quantity: sql`${stock.quantity} - ${wanted}`.as(Schema.Int) })
        .where(eq(stock.itemId, item)),
      Plpgsql.return(wanted), // checked against `returns`
    ]),
);
```

Trigger functions get the trigger's table as typed `NEW` and `OLD`: `NEW` exists when every event has one (INSERT, UPDATE), `OLD` likewise (UPDATE, DELETE), and `Plpgsql.onEvent` narrows by `TG_OP`. Declare the function and its trigger together, or separately: `Trigger.make` then checks the function was written for that table and those events.

```ts
const touch = Trigger.make(
  "posts_touch",
  {
    table: posts,
    timing: "BEFORE",
    events: ["UPDATE"],
    when: ({ NEW, OLD }) => ne(NEW.title, OLD.title),
  },
  ({ NEW }) => Plpgsql.block([Plpgsql.assign(NEW.updatedAt, now), Plpgsql.return(NEW)]),
);

const audit = Function.trigger(
  "posts_audit",
  { table: posts, events: ["INSERT", "UPDATE", "DELETE"] },
  (t) =>
    Plpgsql.block([
      Plpgsql.onEvent(t, {
        INSERT: ({ NEW }) => [q.insert(postLog).values({ postId: NEW.id, action: "created" })],
        DELETE: ({ OLD }) => [q.insert(postLog).values({ postId: OLD.id, action: "deleted" })],
      }),
      Plpgsql.return(Option.none()),
    ]),
);
```

Statements from `Query.unbound` render, embed in bodies and serve as subqueries, but can't be run: running one requires `Query.UnboundQuery`, which nothing provides.

The statements: `assign`, `if` / `elsif` / `else`, `case`, `loop`, `while`, `for` (integer range), `forEach(query, (row) => ...)` (rows typed from the selection), `exit` / `continue`, `return`, `perform`, `into` (from a select or `returning`), `raise.<level>` with `errcode` / `detail` / `hint`, nested `block`s with `declare` and `exception` handlers, `rowCount`, `found`, and `raw` as the escape hatch. Queries from `Query.unbound` are statements too; a bare select is `PERFORM`ed. Arguments and variables are written qualified (`"reserve"."item"`, `"_b1"."quantity"`) and bodies start with `#variable_conflict use_column`, so a variable never clashes with a column of the same name. The tables a body uses become dependencies, created first.

`Function.table` declares a set-returning function (`RETURNS TABLE (...)` from columns, or `RETURNS SETOF table`), queried as a typed source: call it with an alias and its arguments. An argument from another table's column makes it a lateral source. A PL/pgSQL body adds rows with `Plpgsql.returnQuery(query)` or `returnNext`. `Function.procedure` declares a procedure, which `Function.call(proc, args)` runs with `CALL`:

```ts
const postsBy = Function.table(
  "posts_by",
  { args: { author: Column.integer() }, returns: { id: Column.integer(), title: Column.text() } },
  ({ author }) =>
    Function.sql(
      q.select({ id: posts.id, title: posts.title }).from(posts).where(eq(posts.authorId, author)),
    ),
);
const p = postsBy("p", { author: 1 });
db.select({ title: p.title }).from(p); // { title: string }[]
const mine = postsBy("mine", { author: authors.id });
db.select({ name: authors.name, title: mine.title }).from(authors).crossJoinLateral(mine);

const bump = Function.procedure("bump_views", { args: { post: Column.integer() } }, ({ post }) =>
  Plpgsql.block([
    q
      .update(posts)
      .set({ views: sql`${posts.views} + 1`.as(Schema.Number) })
      .where(eq(posts.id, post)),
  ]),
);
yield * Function.call(bump, { post: 2 });
```

`Aggregate.make(name, { args, state, step, final, initial })` declares an aggregate, called like a built-in one (with `.filter` and `.over`). `Operator.make(symbol, { left, right, returns, function })` declares an operator, called as `op(left, right)` with typed operands. `Cast.make(source, target, { function, context })` declares a cast, used through `cast(expr, Column...)`.

SQLite triggers take the same kind of typed body: statements from `Query.unbound` over typed `NEW` / `OLD`, a typed `when`, and `Trigger.raise("abort", message, { when })`.

## Migrations: tables, views, types, functions, triggers

`Migrator.apply(database)` brings a database up to its declaration. Each dialect package has its own `Migrator`, and both share the engine in core (`Migration`).

It handles these kinds of object:

| Kind                                            | Declared with                        | SQLite                         | Postgres                |
| ----------------------------------------------- | ------------------------------------ | ------------------------------ | ----------------------- |
| Tables                                          | `Table.make`                         | yes                            | yes                     |
| Views, typed from a query                       | `View.make`                          | yes                            | yes                     |
| Materialized views, with `refresh`              | `MaterializedView.make`              | –                              | yes                     |
| Indexes: unique, partial, expressions, ordering | `Index.make`, `Index.key`            | yes                            | yes                     |
| Index methods, operator classes, `WITH`         | `Index.make(..., { using, with })`   | –                              | yes                     |
| Triggers, typed or as SQL text                  | `Trigger.make`                       | statements in the trigger body | runs a trigger function |
| Functions, including trigger functions          | `Function.make` / `.trigger`         | –                              | yes                     |
| Enum types                                      | `Type.enum`                          | –                              | yes                     |
| Domains                                         | `Type.domain`                        | –                              | yes                     |
| Extensions, and columns of their types          | `Extension.make` / `ext.type(...)`   | loaded per connection          | yes                     |
| Virtual tables (FTS5, R*Tree, vec0...)          | `Fts5.table`, `VirtualTable.make`... | yes                            | –                       |
| Anything else (policies, sequences, grants...)  | `SchemaObject.raw({ create, drop })` | yes                            | yes                     |

How it works:

1. **State.** The schema state lives in a table, `_effect_orm_schema`. Each applied migration adds one row, holding the database's name, a JSON snapshot of all its objects afterwards, the statements that ran, and the time. Every declared database keeps its own history.
2. **Diff.** Every object snapshots itself to a kind, a name, its dependencies and a definition. Views depend on the tables they read, triggers on their table and function, and tables on the types their columns use. Types a column uses are included even if you don't declare them. The engine diffs the stored snapshot against the declaration.
3. **Order.** Removed or replaced objects are dropped first, dependents before what they depend on. Then objects are created or altered in dependency order.
4. **Dependents.** When a change invalidates other objects, the engine drops and recreates exactly those (`plan.recreated`):
   - A SQLite table rebuild loses the table's indexes and triggers and breaks views over it, so all of those are recreated around the rebuild.
   - A Postgres column type change, or a dropped column, recreates the views over that table. Indexes and triggers are kept.
5. **In place where possible.** These changes are made without dropping anything:
   - New enum values become `ALTER TYPE … ADD VALUE … BEFORE …`.
   - An extension's new version or schema becomes `ALTER EXTENSION … UPDATE` / `SET SCHEMA`.
   - Domain constraints and defaults become `ALTER DOMAIN`.
   - A function body change with the same signature uses `CREATE OR REPLACE`, so its triggers stay.
   - Postgres columns are changed with `ALTER COLUMN` (`TYPE … USING`, `NOT NULL`, defaults, unique and foreign key constraints).
   - Postgres table constraints are dropped and added by name when they change, including foreign key actions and the primary key. A foreign key's referenced table is created first.
   - SQLite uses `ADD COLUMN` where it can, and a table rebuild (copy, drop, rename) where it can't, which includes any constraint change.
6. **Refusals.** A change the dialect can't express fails with `UnsupportedChangeError` before anything runs, for example removing an enum value or changing a domain's base type. A change that can lose data fails with `DestructiveMigrationError` and lists what it would lose (`plan.losses`), unless the version that makes it says so ([below](#versions-drops-renames-and-data)) or you pass `{ allowDestructive: true }`:
   - Dropping a table, a column, a sequence (it forgets its count) or a field of a composite type.
   - Changing a column's type to one that may not hold every value: `double precision` to `integer` rounds, `varchar(20)` to `varchar(10)` truncates, and text `'007'` becomes the integer 7. A widening one, like `integer` to `bigint` or anything to `text`, needs nothing. A cast the migrator doesn't know counts as losing.
   - Making a stored column a generated one, or recreating a SQLite virtual table without its rows.

   Dropping a view, index, trigger or function is not destructive. What a `SchemaObject.raw` object's SQL drops is not known, so it is not counted.

7. **Transactions.** Everything runs in one transaction with the state update.
   - On SQLite, foreign keys are switched off for the migration and checked with `PRAGMA foreign_key_check` before commit.
   - On Postgres, DDL is transactional, and concurrent migrators queue on an advisory lock.

**Old versions of the app.** When the declaration is one the database has already moved on from, `apply` fails with `DatabaseAheadError` instead of undoing the newer migrations. This is what an old deploy that restarts after a newer one has migrated would otherwise do. Going back also happens on purpose, after a code revert or while trying a change locally: pass `{ allowRevert: true }` (`effect-orm apply --allow-revert`), with `allowDestructive` too when it drops something. A database only knows the declarations that were applied to it, so an old one it never had still looks new, unless you name your versions: then `apply` refuses any declaration that lacks a version the database has run.

`Migrator.plan(database)` is the dry run: it returns the changes, the objects it would recreate and the SQL. `Migrator.history(database)` lists past migrations. Renames are not detected: a renamed column shows up as a drop plus an add, which is the safe reading, until a version declares it.

### Versions: drops, renames and data

Most changes need only the edited declaration. For what a diff can't infer or won't do unasked (a drop, a rename, moving data), add a named version. It lists only the objects that are new or changed, and the rest carry over:

```ts
const usersV1 = Table.make("users", { id, name: Column.text(), legacyCode: Column.text() });
const usersV2 = Table.make("users", { id, firstName: Column.text(), lastName: Column.text() });
const accounts = Table.make("accounts", { id, firstName: Column.text(), lastName: Column.text() });

const app = Database.make("app", { users: usersV1, posts }).pipe(
  Database.add(
    "split-name",
    { users: usersV2 },
    {
      drops: ["users.name", "users.legacyCode"],
      run: (from, to) =>
        to
          .update(usersV2)
          .set({
            firstName: sql`split_part(${usersV1.name}, ' ', 1)`.as(Schema.String),
            lastName: sql`split_part(${usersV1.name}, ' ', 2)`.as(Schema.String),
          })
          .all(),
    },
  ),
  Database.add("users-to-accounts", { accounts }, { renames: { users: "accounts" } }),
);
```

- **`drops`** names what the version removes: tables (`"users"`), columns by key (`"users.name"`) and other objects by kind and name (`"index:users_by_email"`, or `"table:core.users"` in a Postgres schema). A column that goes away without being named here is refused, as is an entry that isn't gone.
- **`lossy`** names the columns whose new type may not keep every value.
- **`renames`** keeps the rows: `{ "users.name": "fullName" }` for a column, `{ users: "accounts" }` for a table. Constraint names that Postgres derives from the old name are renamed too. List what uses the renamed thing as well (its views and indexes, and tables with a foreign key to it), declared over the new table.
- **`run`** moves data. `from` and `to` are clients typed against the two versions, on the migration's connection.

Targets are checked against the version before, by the types and again when the declaration is built. `Database.add(previous, "split-name", objects, options)` is the same without `pipe`.

`Migrator.apply(app)` runs each version the database has not run yet, once, in the migration's transaction. Renames come first, and a version with a `run` is split around it:

1. **Expand.** The DDL that adds the next version's tables, columns and objects. A new `NOT NULL` column without a default is added nullable, and nothing is dropped or changed yet.
2. **Run.** A failure rolls the whole migration back, with the step's own typed error: `apply`'s error and requirement types include every version's.
3. **Contract.** The DDL that finishes the next version: `SET NOT NULL`, dropped columns and tables, changed columns, constraints, and changed views and indexes.

The database records the names of the versions it has run, with its schema state. So:

- **Don't change, rename or remove a version** a database you keep has run: add another. You can still edit the latest declaration as usual.
- **Two branches can each add a version.** Whichever order they merge in, a database that ran only one runs the other. If both changed the same object, a database that ran the later one first fails with `ChainStateError` instead of guessing.
- **CI can hold you to this**: [`effect-orm check --base origin/trunk`](#checking-versions-in-ci) fails when a merged version changed.
- **An old deploy can't undo a newer one.** A declaration that lacks a version the database has run fails with `DatabaseAheadError`, which names it. `allowRevert` goes back and forgets that version, so it runs again when it returns.
- **A new database** replays the chain from its first version. One migrated before it had a chain starts at the first version its recorded schema matches, so a version that only moves data runs there too.

`plan.versions` lists the names, `plan.accepted` the losses they declare, and `plan.steps` each pending version's expand and contract statements.

The unnamed form, `Database.add(v1, allObjects, (from, to) => ...)`, lists every object and is recorded by its position (in `_effect_orm_steps`), so steps from two branches clash. It still works, and named versions can follow it. Naming a step that has already run doesn't run it again.

Migration folders (`effect-orm generate`, `EffectOrm.Schema`) hold SQL, so they can't run a version's step and refuse a database that has any. Declare only the latest version there, and write the data change as a custom migration.

Coming from `effect/sql`'s `Migrator`? `Migration.fromEffectMigrator({ loader })` is a `run` that runs its migrations (`Migrator.fromRecord`, `fromGlob`, ...) through `effect/sql`'s own migrator, inside the migration's transaction. They are recorded in its table (`effect_sql_migrations`), so the ones it already ran are skipped:

```ts
import { Migrator } from "effect/sql";

const v2 = v1.pipe(
  Database.add(
    "effect-migrations",
    {},
    {
      run: Migration.fromEffectMigrator({
        loader: Migrator.fromGlob(import.meta.glob("./migrations/*.ts")),
      }),
    },
  ),
);
```

On Postgres, concurrent migrators take turns on an advisory lock: the second waits, then plans against what the first left. `apply(app, { lock: "fail" })` fails with `Migration.LockedError` at once instead, like the `Locked` kind of `effect/sql`'s `MigrationError`.

## The `effect-orm` command

The core package ships an `effect-orm` bin, a thin [Effect CLI](https://effect.website) over the same functions (`MigrationFiles` in core, and each dialect's `Migrator`). It reads `effect-orm.config.ts` from the working directory, or the file `--config` names:

```ts
import { defineConfig } from "@thomasfosterau/effect-orm/Cli";
import { Migrator } from "@thomasfosterau/effect-orm-pg";
import { PgClient } from "@effect/sql-pg";
import { Redacted } from "effect";
import { app } from "./src/schema.ts";

export default defineConfig({
  database: app,
  dialect: Migrator.dialect,
  out: "./migrations", // relative to this file; the default
  connection: PgClient.layer({ url: Redacted.make(process.env.DATABASE_URL!) }), // for verify, plan and apply
});
```

`defineConfig({ databases: [...] })` declares several, and `--database <name>` picks one.

| Command                                                            | What it does                                                                       |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `effect-orm generate [--name <name>]`                              | Write the next migration folder, with what it does in its name.                    |
| `effect-orm generate --custom <name>`                              | Write an empty migration folder to fill in.                                        |
| `effect-orm check`                                                 | Fail when a migration is missing or stale. Needs no database: run it in CI.        |
| `effect-orm check --base <commit>`                                 | Fail when a change could lose data or history ([below](#checking-versions-in-ci)). |
| `effect-orm baseline [--force]`                                    | Take a drizzle-kit folder over (below).                                            |
| `effect-orm verify`                                                | Compare the live database's catalogs with the declaration (Postgres).              |
| `effect-orm plan` / `apply [--allow-destructive] [--allow-revert]` | Show or run the statements `Migrator.apply` would run, without files.              |

The config is a TypeScript module, so run the command on Node 22.18 or later, which strips types. The command runs on `@effect/platform-node`, an optional peer dependency: install it beside the package to use the command.

### Checking versions in CI

`effect-orm check --base origin/trunk` compares the declaration with the one on another branch, for databases migrated with `apply`. It needs no database and no migration files. It fails when:

- a version the base has is gone, reordered, or changed: an old definition, its `renames`, the losses it declares, or whether it has a `run`;
- a change can lose data and no new version names it in `drops` or `lossy`;
- the dialect can't make a change.

It prints the SQL each new version runs, what that can lose, and what can break the app version still deployed: drops, renames and new required columns. An edit of a latest definition that loses nothing needs no version, and is printed as "Without a version".

```yaml
- uses: actions/checkout@v7
- run: git fetch --depth=1 origin ${{ github.base_ref }}
# ... install the dependencies
- run: npx effect-orm check --base FETCH_HEAD
```

The base's source is read from git into a temporary folder and runs with the packages installed here, so a library upgrade doesn't look like a schema change. If the base imports a package the branch has removed, the check fails and says so. Source git doesn't track, such as generated code, isn't there to load. The check can't compare the code inside a `run`, so review changes to it. A branch behind the base fails with the versions it lacks: rebase it.

## Alchemy

`@thomasfosterau/effect-orm-alchemy` is the counterpart of [Alchemy](https://alchemy.run)'s `@alchemy.run/drizzle`: a resource that turns a declared database into migration files on every deploy, and bindings that open a `Client` over Alchemy-managed databases.

```ts
import * as EffectOrm from "@thomasfosterau/effect-orm-alchemy";

// In the stack: providers: Layer.mergeAll(EffectOrm.providers(), Neon.providers(), ...)
const schema = yield * EffectOrm.Schema("app-schema", { database: app }); // dialect: "postgres" by default
const branch = yield * Neon.Branch("app-branch", { project, migrations: schema });

const d1Schema =
  yield *
  EffectOrm.Schema("d1-schema", { database: app, dialect: "sqlite", out: "./migrations/d1" });
const Db = yield * Cloudflare.D1.Database("Db", { migrations: d1Schema });
```

`EffectOrm.Schema` diffs the declaration against the `snapshot.json` stored with the newest migration under `out` (default `./migrations`) and, when they differ, writes the next one as `{out}/{YYYYMMDDHHMMSS}_{database}/migration.sql`. That is drizzle-kit's v1 layout, so every Alchemy database resource with a `migrations` prop (`Neon.Branch`, `Cloudflare.D1.Database`, `Fly.Postgres`, ...) applies it in the same deploy and tracks it in `__alchemy_migrations`. The SQL comes from the same renderers as `Migrator.apply`, so views, indexes, triggers and types are rebuilt around table changes the same way. Changes that can lose data are refused unless `allowDestructive: true`. Removing the resource keeps the files.

The stack module is often imported by Workers too, to declare their bindings. To keep the schema out of their startup, pass `database` as a module path (relative to the working directory, like `Drizzle.Schema`'s `schema`) or a thunk. It is loaded only when the plan resolves the resource's props, and the stored props are still the snapshot:

```ts
EffectOrm.Schema("app-schema", { database: { module: "src/db.ts", export: "app" } }); // export: the module's only Database by default
EffectOrm.Schema("app-schema", { database: () => import("./src/db.ts").then((m) => m.app) });
```

### Taking over from drizzle-kit

A database drizzle-kit (1.0) has been migrating keeps its folder. Point `EffectOrm.Schema` at it with `baseline: true`, declare the same schema, and the next deploy takes it over:

```ts
const schema =
  yield * EffectOrm.Schema("app-schema", { database: app, out: "./migrations", baseline: true });
```

When the newest `snapshot.json` is drizzle-kit's, the resource replays drizzle-kit's snapshots (its base snapshot plus each migration's deltas, merges included) into the state the database is in, checks the declaration against it, and writes a `{timestamp}_{database}_baseline` migration that runs nothing but stores the declaration's snapshot. Alchemy records it after the drizzle-kit migrations, and the next migration holds only the next change. If the two differ, the deploy fails and lists each difference; `baseline: "force"` writes the baseline anyway. Branches that each added a migration and were both merged need no drizzle-kit merge migration first, unless they changed the same thing, or one dropped or renamed something in a table the other changed. The baseline then fails and names what conflicts. Every schema is compared: tables, columns (generated ones too), keys, unique, check and foreign key constraints with their actions, indexes with their methods, operator classes and ordering, enums, views and materialized views. CHECK and generated expressions and view bodies are compared by name only. What Effect ORM cannot declare yet (sequences, policies, grants, row level security) is listed as unchecked and stays in the database as it is. Custom migrations (`drizzle-kit generate --custom`) run SQL their snapshot doesn't record; the objects their `migration.sql` creates or changes (tables, columns, constraints, indexes, views, enums, schemas) are listed as unchecked, naming the folder, instead of as differences. `Generate.baseline` (or `effect-orm baseline`) does the same outside a deploy, and `Migrator.baseline(app)` records the declaration in `_effect_orm_schema` for databases migrated with `apply`.

### Custom migrations

For what declarations can't express yet (data migrations, seeds), `Generate.custom({ out, name })` (or `effect-orm generate --custom <name>`) writes an empty `{timestamp}_{name}/migration.sql` to fill in, timestamped after every migration so it runs after the schema it builds on. Its `snapshot.json` is the previous one unchanged, so `generate` and `check` carry on as if it weren't there. Fill it in before the next deploy, because Alchemy applies it as soon as it exists. Extensions need none of this: declare them with `Extension.make`, and a column made with `ext.type("vector(1024)", schema)` depends on its extension, so it is created first.

### Checking migrations in CI

`effect-orm check` (or `Generate.check`, which takes the same options as `generate`) needs no database. It fails when the declaration has changes no migration holds yet (a schema change committed without its migration), when a migration was generated from another snapshot than the one before it (two branches each added one and both merged, so the later one misses the earlier one's changes), and when the folder still ends in drizzle-kit's snapshots. Each `snapshot.json` records the snapshot it was generated from for this.

`Catalog.verify(app)` (`@thomasfosterau/effect-orm-pg`) (`effect-orm verify`) looks at the live database instead: it reads the catalogs and lists where they differ from the declaration, or from a recorded snapshot you pass, with the same comparison as `baseline`.

At runtime, the bindings build a `Client` over Alchemy's deferred drivers, which connect once per request and never at deploy time:

```ts
import { Postgres } from "@thomasfosterau/effect-orm-alchemy/Postgres"; // also /D1 and /LibSQL
const db = yield * Postgres(app, hyperdrive.connectionString, { client: { prepare: false } });
// fetch: db.select().from(users)
```

| Binding    | Source                                           | Driver (optional peer)                             |
| ---------- | ------------------------------------------------ | -------------------------------------------------- |
| `Postgres` | a connection string, or an Effect of one         | `@alchemy.run/sql` + `@effect/sql-pg`              |
| `D1`       | `Cloudflare.D1.QueryDatabase(db)` or its `raw`   | `@alchemy.run/cloudflare` (D1 has no transactions) |
| `LibSQL`   | `Turso.Connect(db)`, or any `{ url, authToken }` | `@alchemy.run/sql` + `@effect/sql-libsql`          |

Two caveats of the file-based path. The migration history is Alchemy's table, not `_effect_orm_schema`, so pick one way to migrate each database. And on SQLite the files run without the migrator's `PRAGMA foreign_keys = OFF` wrapper, so a table rebuild of a table that other tables reference can fail; additive changes are fine.

### Integration tests on Postgres

`MigrationFiles.applyFolder(out)` runs every migration in a folder against a fresh database, so a test database is built by the same SQL a deploy runs, custom migrations included. It records nothing: use it only for databases made for the run. For a database you keep, such as a local one, `applyFolder(out, { ledger: true })` records each migration in `__alchemy_migrations`, the table Alchemy keeps, and runs only the new ones. It fails before running anything when an applied migration was edited or removed, or a new one sorts before it. `@thomasfosterau/effect-orm-pg/Testing` runs a test in a transaction that always rolls back (`Testing.rolledBack(db)(effect)`, retrying only a failure to connect), and `Testing.attempt(db)(write)` checks a write that should fail inside a savepoint, without aborting the test's transaction. Give the test client a pool of one connection, so every query runs inside the test's transaction.

## PlanetScale

`@thomasfosterau/effect-orm-planetscale` goes deeper into [PlanetScale Postgres](https://planetscale.com/docs/postgres) than a connection string: the roles you declare become the privileges of the credentials PlanetScale issues, branches are created and migrated from the declaration, reads reach replicas through the `Client`, and statements carry query tags for Insights. (Vitess/MySQL databases need a MySQL dialect effect-orm does not have yet.)

Declare roles and grants with the schema (`Role` is in `@thomasfosterau/effect-orm-pg`, so it works on any Postgres):

```ts
import { Role } from "@thomasfosterau/effect-orm-pg";

const reader = Role.make("app_reader"); // NOLOGIN group role
const writer = Role.make("app_writer");

const app = Database.make("app", {
  users,
  posts,
  readAll: Role.grant(reader, ["SELECT"], [users, posts]),
  writePosts: Role.grant(writer, ["SELECT", "INSERT", "UPDATE", "DELETE"], [posts]),
  readCore: Role.grant(reader, ["SELECT"], core), // every table in a schema, now and later
});
```

The migrator creates roles before their grants and revokes before it drops. A role never depends on a table, so recreating a table re-runs only its grants and the role keeps its members; changing a grant's privileges revokes and grants in place.

Then issue PlanetScale credentials that hold exactly those roles, and connect with replicas:

```ts
import {
  Api,
  Branch,
  Connection,
  Credentials,
  QueryTags,
} from "@thomasfosterau/effect-orm-planetscale";

yield * Branch.migrate({ database: "app", branch: "main" }, app);
const creds =
  yield *
  Credentials.create(
    { database: "app", branch: "main" },
    { roles: [writer], ttl: "30 days" }, // a login role with none of PlanetScale's built-in privileges
  );

const DbLive = Db.layer({ app: Connection.config(creds, { replicas: true, pooled: true }) });
const program = main.pipe(Effect.provide(QueryTags.layer({ app: "web" }))); // /*app='web'*/
// Api.layerConfig: PLANETSCALE_ORGANIZATION and PLANETSCALE_SERVICE_TOKEN
```

| Module        | What it does                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `Api`         | Service-token client for branches (create, wait until ready, delete) and roles (create, delete), failing with `PlanetScaleError`               |
| `Credentials` | `create` / `scoped` login roles granted declared roles; `admin`, short-lived credentials inheriting `postgres`; usernames and URLs per target  |
| `Branch`      | `create` / `scoped` branches, `migrate` with the Postgres migrator, `preview`: a migrated branch with credentials, deleted with its scope      |
| `Connection`  | `Db.layer` entries: the primary (PgBouncer on 6432 when `pooled`) and replicas (`\|replica` or stable `\|r-...` tokens, always direct on 5432) |
| `QueryTags`   | SQLCommenter tags on every statement (`layer`, `tagged`), checked against PlanetScale's rules; optional W3C `traceparent`                      |
| `Connector`   | how a connection is opened (`@effect/sql-pg` with verified TLS by default); replace it to tune the driver or in tests                          |

PlanetScale Postgres has no deploy requests (they are Vitess only): a schema change is plain DDL, which `Branch.migrate` runs with the migrator on any branch.

## Typed JSON

JSON columns are declared with a Schema, and the `Json` functions follow it: paths are checked and autocomplete, values written into a document are encoded with the schema at that path, and results decode with the sub-schema. The same calls render to Postgres `jsonb` and SQLite JSON1.

```ts
const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  profile: Column.jsonb(Profile),
});

db.select({ city: Json.get(users.profile, "address", "city") }) // string
  .from(users)
  .where(gt(Json.value(users.profile, "age"), 30));

db.update(users)
  .set({ profile: Json.append(users.profile, ["tags"], "admin") })
  .all();

const pet = Json.elements(Json.get(users.profile, "pets"), "pet");
db.select({ owner: users.id, pet: Json.value(pet.value, "name") })
  .from(users)
  .crossJoin(pet);
```

`Json.object` / `Json.agg` build typed nested results, and `Pg.Json` adds containment, key existence and SQL/JSON path. See [docs/typed-json.md](docs/typed-json.md) for the design and the full list.

## Search (Postgres)

Postgres's other built-in types have columns too, each decoded to a typed value. They are read as text, so every driver returns the same thing:

- `Column.interval()` decodes to an `Interval` (`{ months, days, microseconds }`, built with `Interval.make({ days: 7 })`). `{ mode: "duration" }` decodes to an Effect `Duration`.
- `time`, `timetz`, `localTimestamp` (`timestamp` without a time zone), `char`, `inet`, `cidr`, `macaddr`, `macaddr8`, `bit`, `varbit` and `xml` decode to text.
- `money` decodes to a `BigDecimal`.
- `point`, `line`, `lseg`, `box`, `path`, `polygon` and `circle` decode to plain objects (`Geometric.Point` is `{ x, y }`).

On SQLite, `Column.blob()` stores bytes as a `Uint8Array`.

`Pg.Search` types full-text, trigram and vector search, with `Column.tsvector()`, `Column.regconfig()` and `Column.vector({ dimensions })`:

```ts
const q = Search.websearchToTsquery(docs.config, input); // or a configuration name: "english"
db.select({ id: docs.id, rank: Search.tsRankCd(docs.search, q) })
  .from(docs)
  .where(Search.matches(docs.search, q));

db.select({ name: tags.name, score: Search.similarity(tags.name, input) })
  .from(tags)
  .where(Search.similar(tags.name, input)); // pg_trgm's %, which a trigram index serves

db.select().from(items).orderBy(Search.cosineDistance(items.embedding, embedding)).limit(10);
```

Full-text: `matches` (`@@`), `websearchToTsquery`, `plaintoTsquery`, `phrasetoTsquery`, `toTsquery`, `toTsvector`, `setweight`, `tsRank`, `tsRankCd` (with `weights` and `normalization`) and `tsHeadline`. A query must come from one of the `*Tsquery` functions. Trigram (`pg_trgm`): `similarity`, `wordSimilarity`, `similar` (`%`) and `wordSimilar` (`<%`). Vectors (pgvector): `l2Distance` (`<->`), `cosineDistance` (`<=>`), `negativeInnerProduct` (`<#>`) and `l1Distance` (`<+>`), against another vector or an array of numbers. Declare the extensions with `Extensions.pgTrgm` and `Pgvector.extension` (the distances are also on `Pgvector`).

### Extension requirements

A column whose type comes from an extension requires it of the database its table is declared in, and `Database.make` doesn't type check until the database declares it:

```ts
const places = Table.make("places", {
  id: Column.integer().autoIncrement(),
  at: Column.geometryPoint(4326), // or Postgis.point(4326)
});

Database.make("app", places);
// Table "places" needs extension "postgis". Declare the extension in the same Database.make.
Database.make("app", Postgis.extension, places); // ok
```

`Table.Requirements<typeof places>` is `"postgis"`. For a need the column types don't show, such as a default or check that calls an extension's function, add it with `Table.requires(table, extension)`; for an index whose method or operator class comes from an extension, pass `requires: [Extensions.pgTrgm]` to `Index.make`. Either way the extension is also created before the table or index.

`Extensions` has a typed value for every extension that ships with Postgres (contrib such as `pgTrgm`, `citext`, `hstore`, `ltree`, `cube`, `earthdistance`, `uuidOssp`, `pgcrypto`, `btreeGist`, `postgresFdw`, `pgStatStatements`; the procedural languages such as `plperl` and `plpython3u`; and their transforms such as `jsonbPlpython3u`), plus the PostGIS family (`postgisTopology`, `postgisRaster`...), so you import them rather than spell their names. Extensions that Postgres has since removed (`adminpack`, `oldSnapshot`) or only recently added (`pgLogicalinspect`) note their versions. An extension with functions of its own has a module, with the extension as its `extension` and the functions on the module: `Postgis.extension` with `Postgis.point`, `Postgis.geometry`, `Postgis.dwithin`, `Postgis.distance`, `Postgis.makePoint` and `Postgis.asText`, and `Pgvector.extension` with `Pgvector.vector` and the vector distances. Column types from extensions are also on `Column`, and each requires its extension: `Column.vector({ dimensions })`, `Column.geometry(subtype, srid)`, `Column.geometryPoint(srid)`, `Column.citext()`, `Column.hstore()` (a record of strings), `Column.ltree()`, `Column.cube()`, `Column.seg()`, `Column.isn("isbn13")` and `Column.lo()`. `.with({ schema, version })` installs an extension elsewhere or at a version; columns depend on their extension by name, so the moved one covers them. An extension that needs another (`postgisTopology` needs `Postgis.extension`) requires it of the database too, and is created after it. For anything else, `Extension.make(name, { requires: [...] })`, and `ext.type(sqlType, schema)` for its column types.

### SQLite extensions

SQLite extensions are typed values too, declared in `Database.make` and type checked the same way. Built-in ones (FTS5, R*Tree, Geopoly, the math functions) load nothing; loadable ones (sqlite-vec, sqlean, spellfix1, SQLite's `ext/misc`) are loaded into the connection by `layer({ filename, extensions: [app] })` and by the migrator. Each brings its virtual tables and typed functions:

```ts
const postsSearch = Fts5.table("posts_search", { title: Column.text() }, { content: posts });
const app = Database.make("app", Fts5.extension, posts, postsSearch);

db.select({ id: postsSearch.rowid })
  .from(postsSearch)
  .where(Fts5.match(postsSearch, Fts5.terms(input)))
  .orderBy(Fts5.rank(postsSearch));
```

See [docs/sqlite-extensions.md](docs/sqlite-extensions.md) for FTS5, R*Tree, Geopoly, math functions, sqlite-vec, spellfix1, sqlean and the rest.

## Versioned content trees (Postgres)

`@thomasfosterau/effect-orm-domain` stores [effect-domain](https://github.com/thomasfosterau/effect-domain)'s versioned content trees on Postgres. The tree itself (a hierarchy of levels, checked by `VersionTree.define`) is effect-domain's model; `VersionTree.tables` and `VersionTree.views` derive the tables and views for it, and `VersionChain` writes and reads them:

```sh
npm install effect @thomasfosterau/effect-domain @thomasfosterau/effect-orm @thomasfosterau/effect-orm-pg @thomasfosterau/effect-orm-domain
```

```ts
import { VersionChain, VersionTree } from "@thomasfosterau/effect-orm-domain";

const tree = VersionTree.define({
  work: { columns: { title: Column.text() } },
  book: {
    parent: "work",
    leaf: { pages: Column.integer().nullable() },
    keyed: { name: "locale", columns: { blurb: Column.text().nullable() } },
  },
  film: { parent: "work", leaf: { minutes: Column.integer().nullable() } },
});
const tables = VersionTree.tables(tree, { schema: catalogue, root: { pointers: ["live"] } });
const views = VersionTree.views(tree, tables, { schema: catalogue, pointers: { live: ["book"] } });
const app = Database.make("app", catalogue, VersionTree.group(tables, views));

class Db extends Client.Service<Db>()("app/Db", [app]) {}
const chain = VersionChain.make({ tree, tables, client: Db });

const { id } =
  yield * chain.book.create({ state: { title: "Dune", pages: 412 }, actor: Option.some("ada") });
yield *
  chain.book.update({ id, patch: { pages: 896 }, actor: Option.some("ada"), expectedVersion: 0n });
yield *
  chain.book.setPointer({
    pointer: "live",
    id,
    version: Option.some(1n),
    actor: Option.some("ada"),
  });
```

Each level is a stable identity table plus a version table, joined up an `(id, version)` foreign-key chain to the root's `node` and `node_version`; a keyed leaf adds a table per key (a locale's translations), and each named pointer an append-only log. The views (`book_view`, `book_locale_view`, `book_live_view`, and a branch view per marker that asks for one) read the head version and fail closed: a node whose head is missing a level's row yields no row, never an older one. Every chain write appends a version in a savepoint, so a failed write leaves the caller's transaction usable, and two writers racing for one version get one `VersionConflict`. A fact-scoped level (`kind: "fact-scoped"`) keeps each of its columns in a `${level}_${column}` fact table keyed `(id, version)`, written only at the versions that hold a value, so its version table is a spine and its columns read as nullable. A level's `refinable` hook puts `ON UPDATE CASCADE` on the `(id, type)` keys of it and every level below it, so a node can move to a leaf further down its path, which the lower leaf's `save` does in the version it writes. A level with several parents is not supported yet.

`root.versionConstraints` adds constraints to the root version table, as `root.identityConstraints` does to the identity table. `names` renames views, in `VersionTree.views` and `OntologyTree.views`, so one you write can take the name a derived one would have: `names: { book_view: "current_book" }`. A name that is no view's throws.

`OntologyTree` and `InstanceRepository` store an effect-domain aggregate without a tree of your own: `OntologyTree.make` derives a leaf per type, under its supertype, and `InstanceRepository.layer` is the aggregate's `Repository` and `History` over it. Every accepted command appends a version, with who made it, when and why; refining an instance moves its node, and each locale of a translated type is a row of its `locale` level.

```ts
import { InstanceRepository, OntologyTree, VersionTree } from "@thomasfosterau/effect-orm-domain";

const pages = OntologyTree.make(Pages, { tables: { schema: catalogue } }); // Pages: Aggregate.forRoot(Page, ...)
const views = OntologyTree.views(pages, { schema: catalogue });
const app = Database.make("app", catalogue, VersionTree.group(pages.tables, views));
class Db extends Client.Service<Db>()("app/Db", [app]) {}
const PagesLive = InstanceRepository.layer(Pages, { ...pages, client: Db });

yield * Transaction.atomically(Aggregate.execute(Pages, id, new Retitle({ title: "Dune" })));
```

Run it with effect-domain's `SqlTransaction.layer` over the same `SqlClient`. An aggregate's ids must encode to UUIDs.

`OntologyTree.views` derives the current-version views of the aggregate's types, keyed by type name and typed from its fields, with a `keyed` view per translated type (a row per locale) and `pointers` as in `VersionTree.views`:

```ts
const { Page } = views.leaves; // page_view: every page, its subtypes' included
yield * db.select({ id: Page.id, title: Page.title }).from(Page);
```

A type's own `createdAt` (effect-domain's `Audit`) is the view's, in place of version 0's timestamp.

## Portable tables

`Column` from the core package has the SQL-standard types every dialect supports: `integer`, `bigint`, `real`, `text`, `varchar(n)`, `literals`, `boolean`, `timestamp`, `date` and `numeric(p, s)`. A table built only from them runs unchanged on SQLite and Postgres (booleans are bound as 0/1 and timestamps as epoch milliseconds on SQLite), and its queries accept standard SQL only.

`Pg.Column` and `Sqlite.Column` re-export every core column and add the dialect's native types (`jsonb`, `uuid`, `tsvector`, `blob`...). `Pg.Table.make` and `Sqlite.Table.make` mark a table as the dialect's even when its columns are all portable, and `Pg.Table.of(table)` marks an existing one, so its queries can use that dialect's syntax:

```ts
import { Column, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";

const events = Table.make("events", { id: Column.integer(), at: Column.timestamp() }); // portable
const pgEvents = Pg.Table.of(events); // same table, Postgres syntax allowed

db.select().from(events).for("update"); // type error: row locks are Postgres only
db.select().from(pgEvents).for("update"); // ok
```

Typed JSON stays in the dialect packages (`Pg.Column.jsonb`, `Sqlite.Column.json`), because the two store and compare JSON differently.

## Tables from Effect Schemas

`Table.fromSchema` makes a table of a `Schema.Struct` or `Schema.Class`, so a domain type you already have can be a table. Each field becomes a column whose SQL type comes from what the field encodes to, and the field stays the column's codec, so rows decode to the schema's types:

```ts
class User extends Schema.Class<User>("User")({
  id: Schema.Int, // integer
  email: Schema.String.check(Schema.isMaxLength(320)), // varchar(320)
  bio: Schema.NullOr(Schema.String), // text, nullable
  admin: Schema.Boolean, // boolean (0/1 on SQLite)
  joinedAt: Schema.DateTimeUtc, // timestamp with time zone
}) {}

const users = Table.fromSchema(
  "users",
  User,
  {
    id: (c) => c.primaryKey().autoIncrement(), // refine the inferred column
    joinedAt: Column.timestamp().defaultSql("CURRENT_TIMESTAMP"), // or replace it
  },
  (t) => [Constraint.unique().on(t.email)],
);

Table.Select<typeof users>; // the class's fields
Table.Insert<typeof users>; // id, bio and joinedAt optional
```

Overrides are typed: one must keep the field's type (`Column.integer()` for a string field is a type error), and a field with no portable column (an array, a `Date`, an optional key) is a type error until it has one. `Pg.Table.fromSchema` also stores UUID strings (`isUUID`) as `uuid`, `Date`s as `timestamptz`, `Uint8Array`s as `bytea`, and arrays, structs and classes as `jsonb`; `Sqlite.Table.fromSchema` stores bytes as `BLOB` and documents as JSON text. `Column.fromSchema(field)` (and the dialect versions) make one column. Foreign keys go in the overrides (`(c) => c.references(() => users.id)`), so relations stay typed.

Annotations name and type columns without changing any types. A field's `sqlColumn` sets its SQL name or type, and a struct's or class's `sqlTable.naming` names the other columns. `.named(...)` in an override still wins:

```ts
class Profile extends Schema.Class<Profile>("Profile")(
  {
    profileId: Schema.Int, // profile_id
    displayName: Schema.String.annotate({ sqlColumn: { name: "shown_as" } }),
    homePage: Schema.String.annotate({ sqlColumn: { type: "varchar(2048)" } }),
  },
  { sqlTable: { naming: "snake_case" } }, // or (key) => ...
) {}
```

Keys, defaults and foreign keys stay in the overrides, where the types see them. With snake_case names, `SqlModel` (which uses the field names) needs the client's name transforms.

### From `Model.Class`

`Table.fromModel` does the same for an `effect/schema` `Model.Class`, over its `select` fields, and reads what the variants say about them. A `Model.GeneratedByDb` field needs an override saying how the database fills it, and is then optional on insert. A field whose `insert` variant has a constructor default (`Model.DateTimeInsert`, `Model.UuidV4Insert`) gets that default as the column's `defaultEffect`, which runs when the insert runs, with the caller's services (a `TestClock` sets `createdAt`). The same class keeps working with `SqlModel.makeRepository`:

```ts
class Article extends Model.Class<Article>("Article")({
  id: Model.GeneratedByDb(Schema.Int),
  title: Schema.String,
  createdAt: Model.DateTimeInsert, // text, filled on insert
}) {}

const articles = Table.fromModel("articles", Article, {
  id: (c) => c.primaryKey().autoIncrement(), // required: the database generates it
});

db.insert(articles).values({ title: "Hello" }); // id and createdAt filled
```

`Pg.Table.fromModel` and `Sqlite.Table.fromModel` store what their `fromSchema` stores. `Model.FieldOption` fields (an `Option` stored as `NULL`) aren't supported yet.

### From annotated models

`Table.fromSchema` suits a schema that describes the row. When the model is a wire type that differs from the row, or lives in a package that can't import the ORM, annotate its fields with `@thomasfosterau/effect-orm-model` and derive the table:

```ts
// The models package: this module imports only effect.
import * as Annotation from "@thomasfosterau/effect-orm-model/Annotation";

const dbColumn = Annotation.dbColumnFor<"text" | "integer">();
const Article = Schema.Struct({
  title: dbColumn(Schema.NonEmptyString, { column: "title", kind: "text", notNull: true }),
  words: dbColumn(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), {
    column: "word_count",
    kind: "integer",
    notNull: true,
  }),
});

// The database package.
import { Derive } from "@thomasfosterau/effect-orm-model";

const columns = Derive.columnsWith({ text: () => Column.text(), integer: () => Column.integer() });
const articles = Table.make(
  "articles",
  { id: Column.integer().autoIncrement(), ...columns(Article.fields) },
  Derive.checks(Article.fields), // CHECK ("word_count" >= 0)
);
```

Literals and numeric bounds become CHECK constraints, and annotated references foreign keys. The package also has allow-listed sorting and keyset paging. See [its README](packages/model/README.md), and [Moving from effect-drizzle-ext](docs/moving-from-effect-drizzle-ext.md).

## Conditional and null expressions

```ts
db.select({
  about: coalesce(users.bio, users.name), // Expr<string>: one argument is never NULL
  age: coalesce(users.age, 0),
  views: nullif(posts.views, 0), // NULL when 0
  heat: caseWhen(gte(posts.views, 100), "hot").when(gte(posts.views, 10), "warm").else("cold"), // Expr<string>; without else, Option<string>
  rank: caseOf(posts.status).when("draft", 0).when("published", 1).else(2),
  label: cast(posts.views, Pg.Column.text()), // CAST(... AS text), typed by the column
  best: greatest(posts.rating, 4), // NULLs ignored on both dialects
})
  .from(posts)
  .where(isDistinctFrom(users.bio, null)) // also isNotDistinctFrom
  .orderBy(asc(users.age, { nulls: "last" }));
```

`and`, `or` and a select's `where` leave out `undefined`, so an optional filter needs no array to build:

```ts
db.select()
  .from(posts)
  .where(
    and(
      author === undefined ? undefined : eq(posts.authorId, author),
      minViews === undefined ? undefined : gte(posts.views, minViews),
    ),
  );
```

With nothing left, `and` holds for every row and `or` for none. An `update` or `deleteFrom` whose conditions were all `undefined` throws rather than touch every row; use `.all()` for that.

`row(a, b, ...)` is a row value, compared left to right with another row or a tuple of values, on both dialects. On Postgres, `Postgres.any(...)` and `Postgres.all(...)` put `ANY (...)` / `ALL (...)` over a one-field subquery or an array on the right of a comparison:

```ts
// Keyset pagination: the page after the last row seen.
db.select()
  .from(posts)
  .where(gt(row(posts.publishedAt, posts.id), [lastAt, lastId]));
db.select()
  .from(pairs)
  .where(
    inArray(row(pairs.a, pairs.b), [
      [1, "x"],
      [2, "y"],
    ]),
  );

db.select()
  .from(posts)
  .where(eq(posts.authorId, Postgres.any(admins))); // = ANY (SELECT ...)
db.select()
  .from(posts)
  .where(gt(posts.views, Postgres.all(thresholds))); // > ALL (...)
```

`sumDistinct` and `avgDistinct` join `countDistinct`. Any aggregate takes `.filter(predicate)` (`FILTER (WHERE ...)`), and `stringAgg` joins a group's strings, in the order given (`string_agg` on both dialects):

```ts
db.select({
  author: posts.authorId,
  published: count().filter(eq(posts.status, "published")),
  titles: stringAgg(posts.title, ", ", { orderBy: [asc(posts.title)] }), // Option<string>
})
  .from(posts)
  .groupBy(posts.authorId);
```

An ordered or DISTINCT aggregate can't also be a window function, so it has no `.over`. `Pg.Postgres` adds `arrayAgg` (ordered too), `boolAnd` and `boolOr`; the statistics `stddev`, `variance` (and their `Pop`/`Samp` forms), `corr`, `covarPop`, `covarSamp`, `regrSlope` and `regrIntercept`; and the ordered-set aggregates `percentileCont(0.5, x)` (a median), `percentileDisc` and `mode`; and the hypothetical-set aggregates `hypotheticalRank(value, x)` (the rank `value` would have among the sorted `x`), `hypotheticalDenseRank`, `hypotheticalPercentRank` and `hypotheticalCumeDist`. Grouping sets go in `groupBy`: `Postgres.rollup(a, b)`, `Postgres.cube(a, b)` and `Postgres.groupingSets([a, b], [a], [])`. Their subtotal rows hold NULL for the columns they don't group by, so the columns of the tables they name become nullable in the result, and `Postgres.grouping(a, b)` tells the rows apart (0 on the most detailed ones).

`greatest` and `least` ignore NULLs, as Postgres does, on SQLite too, where the scalar `max`/`min` would return NULL.

## SQL functions

Functions both dialects have are exported flat, like `eq` and `count`, and render each dialect's SQL where it differs. A result is nullable when an argument is.

```ts
db.select({
  initial: upper(substr(users.name, 1, 1)),
  handle: lower(replace(trim(users.name), " ", "-")),
  short: left(posts.title, 20), // also right
  at: position(users.email, "@"), // strpos on Postgres, instr on SQLite
  label: concat(posts.title, " (", posts.status, ")"), // NULL if any part is
  score: round(posts.rating, 1), // also abs, ceil, floor, trunc, sign, sqrt, power, mod, exp, ln, log10
})
  .from(posts)
  .where(gt(now(), posts.publishAt)); // now() compares with either dialect's timestamp columns
```

Functions only one dialect has are in that dialect's namespace, `Pg.Postgres` and `Sqlite.Sqlite`, and need a table of that dialect in the query (see "Dialects" below):

```ts
const { Postgres } = Pg;
db.select({ day: Postgres.dateTrunc("day", events.at), n: count() })
  .from(events)
  .groupBy(Postgres.dateTrunc("day", events.at));
// also initcap, lpad/rpad, repeat, reverse, splitPart, regexpReplace, concatWs, md5,
// matches (~, ~*), ilike, startsWith, extract, toChar, toTimestamp, clockTimestamp,
// genRandomUuid, random, pgTypeof; aggregates arrayAgg, boolAnd, boolOr

const { Sqlite: Lite } = Sqlite;
db.select({ month: Lite.strftime("%Y-%m", events.at), next: Lite.date(events.at, "+1 day") }).from(
  events,
);
// also time, datetime, julianday (over millisecond timestamps), printf, glob, hex, quote,
// typeOf, unicode, randomblob, changes, totalChanges, lastInsertRowid, version
```

## Nested selections and counts

A selection nests: `select({ id: users.id, author: { name: users.name, post: { title: posts.title } } })` returns rows shaped the same way. A nested object is always an object; after an outer join its fields are nullable as they would be at the top level.

`db.count(posts, eq(posts.authorId, 1))` counts rows. `countOf(table, where?)` is the same count as an expression (a scalar subquery), whose condition may read the query around it:

```ts
db.select({ name: users.name, posts: countOf(posts, eq(posts.authorId, users.id)) }).from(users);
```

## Subqueries, raw SQL and row locks

A query is also a subquery. A correlated one names the enclosing query's tables with `correlate`, and can't be run on its own:

```ts
const commented = db.select().from(comments).correlate(posts).where(eq(comments.postId, posts.id));

db.select().from(posts).where(exists(commented)); // also notExists
db.select()
  .from(users)
  .where(inArray(users.id, db.select({ id: comments.authorId }).from(comments)));
db.select({
  title: posts.title,
  comments: scalar(
    db.select({ n: count() }).from(comments).correlate(posts).where(eq(comments.postId, posts.id)),
  ),
}).from(posts);

// A grouped subquery, joined under an alias
const top = db
  .select({ authorId: posts.authorId, views: max(posts.views) })
  .from(posts)
  .groupBy(posts.authorId)
  .as("top");
db.select({ name: users.name, views: top.views })
  .from(users)
  .innerJoin(top, eq(top.authorId, users.id));
```

A subquery can also be a common table expression: `db.with(...)` names it in `WITH` and the query reads it by name, as often as it likes; later ones may read earlier ones. `Query.recursive` builds `WITH RECURSIVE`: a base query, and a step that reads the rows found so far through `self` (typed like the base). Select from it like any subquery; it brings its own `WITH RECURSIVE`.

```ts
const popular = db
  .select({ id: posts.id, authorId: posts.authorId })
  .from(posts)
  .where(gt(posts.views, 20))
  .as("popular");
db.with(popular)
  .select({ name: users.name, n: count() })
  .from(popular)
  .innerJoin(users, eq(users.id, popular.authorId))
  .groupBy(users.name);

const subtree = Query.recursive(
  "subtree",
  db.select({ id: folders.id }).from(folders).where(eq(folders.id, rootId)),
  (self) =>
    db.select({ id: folders.id }).from(folders).innerJoin(self, eq(folders.parentId, self.id)),
  { distinct: true }, // UNION instead of UNION ALL: stops on cycles
);
db.select()
  .from(files)
  .where(inArray(files.folderId, db.select({ id: subtree.id }).from(subtree)));
```

On Postgres, `Query.recursive` also takes `search: { first: "depth" | "breadth", by: [...], set: "seq" }` (`SEARCH ... FIRST BY ... SET seq`: sort by `seq` for that order) and `cycle: { by: [...], set: "looped", using: "path" }` (`CYCLE ... SET looped USING path`: stop when a row repeats one on its path). The columns they add are typed: `looped` is a boolean, while `seq` and `path` are Postgres records, there to sort by or pass along.

A subquery belongs to no client: one built from `Query.unbound` or from another client runs on the client that reads it, on the database that has its tables.

`query.as(name, { materialized: true })` renders `AS MATERIALIZED` (compute it once) and `{ materialized: false }` renders `AS NOT MATERIALIZED` (let the planner inline it), on both dialects.

On Postgres, a write with `returning` is a data-modifying CTE too: `.as(name)` gives a source typed like its returned rows, and a query that reads it puts the write in its `WITH`. The write runs once, whether or not the query reads every row. Put it in the top-level query (Postgres doesn't allow one in a subquery); `insert(...).select(query)` puts the query's `WITH` before `INSERT`. A query that reads one runs on the primary. `.as` on the write to a SQLite or portable table is a type error.

```ts
// Move drafts to the archive in one statement.
const moved = db
  .deleteFrom(posts)
  .where(eq(posts.status, "draft"))
  .returning({ title: posts.title, views: posts.views })
  .as("moved");
db.insert(archive).select(db.select().from(moved));
```

Besides tables and subqueries, a query can read rows given in it. `Query.values(alias, columns, rows)` is a `VALUES` list, its columns typed by column builders, on both dialects. On Postgres, `Postgres.generateSeries(alias, start, stop, step?)` counts in a `value` column, and `Postgres.unnest(alias, columns, arrays, { ordinality })` turns arrays into columns side by side, with one parameter per array however long it is:

```ts
const wanted = Query.values("wanted", { id: Column.integer(), label: Column.text() }, [
  { id: 1, label: "first" },
  { id: 3, label: "third" },
]);
db.select({ title: posts.title, label: wanted.label })
  .from(posts)
  .innerJoin(wanted, eq(wanted.id, posts.id));

const days = Postgres.generateSeries("day", 1, 7);
const picks = Postgres.unnest(
  "picks",
  { id: Pg.Column.integer() },
  { id: ids },
  { ordinality: "n" },
);
```

`Postgres.rowsFrom(alias, [sources], { ordinality })` is `ROWS FROM (...)`: `generateSeries` and `unnest` sources side by side, padded with NULLs where one runs out, so its columns are all nullable. `Postgres.tableSample(table, "bernoulli" | "system", percent, { repeatable })` reads a random sample of a Postgres table, in FROM or a join in place of the table, with the table's columns.

```ts
const sample = Postgres.tableSample(events, "bernoulli", 1, { repeatable: 42 });
db.select({ n: count() }).from(sample);
```

Window functions compute over the rows around each one without grouping them: `rowNumber`, `rank`, `denseRank`, `percentRank`, `cumeDist`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue` and `nthValue`, plus `count`, `sum`, `avg`, `min` and `max`, each with `.over({ partitionBy, orderBy, frame })`. Every part of the window is optional. A window function goes in the selection or `orderBy`; filtering on one takes a subquery. A window is a plain object, so one spec can be shared by several functions, as SQL's `WINDOW w AS (...)` clause does.

```ts
const byAuthor = { partitionBy: [posts.authorId], orderBy: [desc(posts.views)] };
const ranked = db
  .select({
    title: posts.title,
    r: rowNumber().over(byAuthor),
    prev: lag(posts.views).over(byAuthor), // number | null; lag(e, 1, 0) is number
    running: sum(posts.views).over({
      orderBy: [posts.id],
      frame: { rows: ["unboundedPreceding"] },
    }),
    moving: avg(posts.views).over({
      orderBy: [posts.id],
      frame: { rows: [{ preceding: 1 }, { following: 1 }] }, // also range, groups; exclude: "currentRow" | "group" | "ties"
    }),
  })
  .from(posts)
  .as("ranked");
db.select({ title: ranked.title }).from(ranked).where(eq(ranked.r, 1)); // top post per author
```

Besides `innerJoin` and `leftJoin`, `rightJoin` keeps every row of the table it joins and makes the tables before it nullable, and `fullJoin` keeps unmatched rows of both sides. Postgres needs an equality condition for a full join. `crossJoin` takes no condition. In place of a predicate, a join takes `using("authorId", ...)` (`USING ("author_id")`: keys the joined table and a table before it both have, under the same SQL name) or `natural()` (`NATURAL ... JOIN`: every column name both sides share, so a column added later changes the join).

Selects combine with `union`, `unionAll`, `intersect` and `except` (methods or functions, left to right, fields matched by name), and the result is a query and a subquery in turn. A correlated subquery in a join needs a lateral join (Postgres):

```ts
const people = union(
  db.select({ name: users.name }).from(users),
  db.select({ name: authors.name }).from(authors),
).orderBy("name");

const recent = db
  .select({ body: comments.body })
  .from(comments)
  .correlate(posts)
  .where(eq(comments.postId, posts.id))
  .orderBy(desc(comments.id))
  .limit(3)
  .as("recent");
db.select({ title: posts.title, body: recent.body }).from(posts).crossJoinLateral(recent);

db.selectDistinctOn([versions.docId], { id: versions.docId, v: versions.version })
  .from(versions)
  .orderBy(versions.docId, desc(versions.version));
```

The `sql` tag takes trusted fragments: `sql.raw(text)`, `sql.identifier(name)`, `sql.join(fragments, separator)` and `sql.empty()`; `.mapWith(schema)` is Drizzle's name for `.as(schema)`. A table in the tag is written as its quoted, schema-qualified name and counts as read, so migrations create it first and reactive queries listen to it: ``sql`(SELECT count(*) FROM ${posts})`.as(Schema.Int)`` (alias and derived sources: just their name). On Postgres, `.for("update" | "no key update" | "share" | "key share", { noWait, skipLocked, of })` locks the rows a select reads, and always runs on the primary.

For code that only knows names at run time, such as an auth library's adapter, `Database.table(app, "users")` and `Table.column(users, "email")` look tables and columns up by key or SQL name (as `Option`s). Every builder accepts them; rows and values are untyped.

`returning()` gives an array. `.first()` on it is an `Option` of the first row, and `.one()` the row itself, failing with `Cause.NoSuchElementError` when the write touched none, as on a select:

```ts
const ada = yield * db.insert(users).values({ name: "Ada", email }).returning().one();
```

## Writes that read other tables

`insert(table).select(query)` inserts a query's rows. Its fields must be the table's columns, with assignable types, and include the required ones. `update(table).from(other)` lets `set` and `where` read another table or subquery. `deleteFrom(table).using(other)` does the same for a delete, on Postgres only; on SQLite, use `.where(exists(...))`.

```ts
db.insert(archive).select(
  db.select({ id: posts.id, title: posts.title }).from(posts).where(lt(posts.publishAt, cutoff)),
);

const totals = db
  .select({ authorId: posts.authorId, n: count() })
  .from(posts)
  .groupBy(posts.authorId)
  .as("totals");
db.update(users).from(totals).set({ postCount: totals.n }).where(eq(users.id, totals.authorId));

db.deleteFrom(comments)
  .using(users)
  .where(and(eq(comments.authorId, users.id), eq(users.banned, true)));
```

A column with a `defaultFn` or `defaultEffect` must be selected in `insert(...).select(...)`, because the database can't run the function. Both run per row when the insert runs (`yield*`), not when it is built; `defaultEffect(effect)` may be asynchronous and reads the caller's services.

## Conflict clauses

`onConflictDoNothing` and `onConflictDoUpdate` work on both dialects. On Postgres, their `target` may name a constraint instead of columns: `{ constraint: "users_email_key" }` renders `ON CONFLICT ON CONSTRAINT`. On SQLite, `.or(action)` sets an insert's or update's conflict resolution: `INSERT OR REPLACE` (SQLite's `REPLACE INTO`), `INSERT OR IGNORE`, and `abort`, `fail` and `rollback`. Each of these is a type error on a table of the other dialect, or on a portable table.

```ts
db.insert(users)
  .values({ name: "Ada", email })
  .onConflictDoUpdate({
    target: { constraint: "users_email_key" },
    set: { name: excluded(users.name) },
  });

db.insert(notes).values(rows).or("ignore"); // INSERT OR IGNORE INTO "notes" ...
db.update(notes).set({ slug }).where(eq(notes.id, id)).or("replace");
```

## MERGE

`db.mergeInto(table).using(source, on)` (Postgres 15+) inserts, updates or deletes rows of a Postgres table by how they match a source's rows. The source is a table or a subquery `.as(name)`. The `WHEN` clauses are tried in order, and the first whose condition holds acts. Each clause sees only what SQL lets it read: `whenMatched` may read the target and the source, `whenNotMatched` only the source, and `whenNotMatchedBySource` (Postgres 17+) only the target. A MERGE isn't runnable until it has a clause. `returning` (Postgres 17+) returns the target's rows, and `Postgres.mergeAction()` says which action made each one. Only a MERGE's `returning` accepts it.

```ts
const rows =
  yield *
  db
    .mergeInto(stock)
    .using(deliveries, eq(stock.item, deliveries.item))
    .whenMatched(eq(deliveries.discontinued, true))
    .delete()
    .whenMatched()
    .update({ qty: deliveries.qty })
    .whenNotMatched()
    .insert({ item: deliveries.item, qty: deliveries.qty })
    .whenNotMatchedBySource()
    .update({ qty: 0 })
    .returning({ item: stock.item, action: Postgres.mergeAction() });
```

## Streaming selects

`.stream()` turns a select into a `Stream` of decoded rows, for results too large to hold in memory:

```ts
yield *
  db.select().from(events).where(gt(events.at, since)).stream().pipe(Stream.runForEach(publish));
```

On Postgres it is one statement read through the driver's `Statement.stream` (`@effect/sql-pg` uses a cursor). The SQLite drivers of `effect/sql` can't stream, so there it reads pages of `pageSize` rows (`stream({ pageSize })`, default 1000) by keyset pagination: each page seeks past the last row by the query's order plus the primary key. That works for a single table with a primary key, ordered by none or only non-null columns of it, without `groupBy`, `having` or `distinct`. Other queries are read whole and then streamed. Pages are separate statements, so outside a transaction they can see writes made meanwhile.

On Postgres, `Cursor.stream(query, { batchSize })` reads a built query through a server-side cursor (`DECLARE` / `FETCH`), so the server holds the result and the client one batch at a time, on PGlite too; run it inside `db.transaction`. `Cursor.open(query, { scroll: true })` gives a scoped cursor with `fetch(direction)` and `move(direction)` (`"next"`, `"last"`, `{ absolute: n }`, `{ backward: n }`...), its rows decoded like the query's.

## Metadata and generic helpers

`Table.getColumns`, `Table.getName` and `Table.getConfig` (primary key, unique constraints, foreign keys and checks, whether declared on a column or the table) read a table, alias or view; `View.getConfig` gives a view's query and the tables it reads. Clauses that keep a query's shape return the same type, so a helper over `Query.AnySelect` keeps its caller's row type:

```ts
const page = <Q extends Query.AnySelect>(query: Q, n: number, size: number): Q =>
  query.limit(size).offset(n * size);

const query = page(db.select({ name: users.name }).from(users), 2, 20); // still yields { name: string }[]
```

`Query.Row<Q>` is a query's row type, `Query.Sources<Q>` the tables it reads, and `Query.Scope<Q>` what its clauses accept (those tables, plus the markers of its dialect's own syntax).

## Listen and notify (Postgres)

`Channel.json(name, schema)` (or `Channel.text(name)`, or `Channel.make(name, codec)` for any codec to text) declares a channel with a typed payload. `Channel.notify(channel, value)` sends one with `pg_notify`, so inside `db.transaction` it is delivered on commit. `Channel.listen(channel)` is a `Stream` of decoded payloads that holds a listening connection until it ends; it needs `@effect/sql-pg` or `@effect/sql-pglite`, and fails with a `PayloadError` on a payload that does not decode. A payload sent before `LISTEN` has registered is missed; `Channel.subscribe(channel)` is a scoped effect that succeeds once it has, with the stream.

```ts
const orders = Channel.json("orders", Schema.Struct({ id: Schema.Number }));
yield *
  Channel.listen(orders).pipe(
    Stream.runForEach((order) => Effect.log(order.id)),
    Effect.forkChild,
  );
yield * db.transaction(Channel.notify(orders, { id: 42 }));
```

## Query plans

`Explain.explain(query, { analyze, buffers, verbose, settings })` (Postgres) runs `EXPLAIN (FORMAT JSON)` on a built query, a fragment or SQL text, and returns a typed plan: `root` and `nodes` (`nodeType`, `relationName`, `indexName`, costs, and actual times and rows after `analyze`), `planningTime`, `executionTime`, and `uses(index)`. `analyze` runs the statement; add `rollback: true` to undo a write. On SQLite, `Explain.queryPlan(query)` reads `EXPLAIN QUERY PLAN` into a tree of steps, with `uses(index)` and `fullScans`.

```ts
const plan =
  yield *
  Explain.explain(db.select().from(posts).where(eq(posts.author, 42)), {
    analyze: true,
  });
plan.uses(postsByAuthor); // true
```

## Maintenance and pragmas

On Postgres, `Maintenance.vacuum(tables, { full, freeze, analyze, skipLocked, indexCleanup, parallel })`, `Maintenance.analyze(tables)`, `Maintenance.reindex(indexOrTable, { concurrently })` and `Maintenance.cluster(table, index)` run on declared tables and indexes (`VACUUM` and concurrent reindexing outside a transaction). On SQLite, `Pragma` reads and sets typed pragmas: `foreignKeys` / `setForeignKeys`, `journalMode` / `setJournalMode`, `userVersion` / `setUserVersion`, `tableInfo(table)`, `integrityCheck()`, `quickCheck`, `foreignKeyCheck(table)` and `optimize`, plus `vacuum({ into })`, `analyze` and `reindex`.

## Attached databases and json_tree (SQLite)

`Attach.make("archive")` declares an attached database: `archive.table(...)` declares its tables (queried as `"archive"."posts"`), and `archive.attach(file)` / `archive.detach` run `ATTACH` / `DETACH` on the connection. The migrator manages the main database, so migrate an attached file with its own `Database`. `Json.tree(column, alias)` is `json_tree` as a source to join: every node of a document with its `key`, `atom`, `type`, `id`, `parent`, `fullkey` and `path`.

## Query metrics and hooks

Every statement updates two metrics, `effect_orm.queries` (a counter) and `effect_orm.query.duration` (a timer), with `db.operation.name`, `db.collection.name`, `db.system.name`, `db.namespace` and `outcome` attributes, and runs the hooks of `Observability.onQuery` in scope. A hook is the per-request kind: count a request's queries without wrapping the client.

```ts
const countQueries = <A, E, R>(handler: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const count = yield* Ref.make(0);
    const result = yield* handler.pipe(
      Observability.onQuery(() => Ref.update(count, (n) => n + 1)),
    );
    yield* Effect.annotateCurrentSpan("db.queries", yield* Ref.get(count));
    return result;
  });
```

The event carries the operation, table, SQL, dialect, database, read or write access, duration and the failure's tag; the table, database and failure are `Option`s.

## How it leans on Effect

| Piece        | What does the work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Column types | One `Schema` codec per column. `boolean()` is `BooleanFromBit`, `timestamp()` is `DateTimeUtcFromMillis`, `json(S)` is `fromJsonString(S)`, and `custom(sqlType, codec)` covers anything else.                                                                                                                                                                                                                                                                                                                                                                      |
| Queries      | Builders are immutable, and a finished builder is an `Effect` (`Effectable.Class`). There is no `.execute()`: you `yield*` it, or retry, race or pipe it like any effect.                                                                                                                                                                                                                                                                                                                                                                                           |
| Parameters   | Encoded with the column's schema at run time, so `true` is sent as `1` and JSON as text. Bad values fail with `EncodeError`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Rows         | Decoded with a schema built from the selection. Unexpected data fails with `DecodeError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Errors       | `SqlError` from `effect/sql`, with reasons like `SerializationError` and `isRetryable`, plus `EncodeError` and `DecodeError` (both `Schema.TaggedError`s, so they cross RPC and `HttpApi` boundaries) and `Cause.NoSuchElementError` from `.one()`, as `SqlSchema.findOne` fails. Writes also fail with a `DatabaseError.ConstraintViolation` (see below). Inserts without `returning` can't fail with `DecodeError`. A declaration the library can't accept (a constraint on a missing column, a query with no rows) throws a `DeclarationError` when it is built. |
| Services     | `Client.Service` is a `Context.Service` whose `layer` builds each database's `SqlClient` layers and the client over them. `Client.make` builds the same client as a plain value from effects.                                                                                                                                                                                                                                                                                                                                                                       |
| Replicas     | Whether a read may go to a replica comes from the fiber's context: the SqlClient's transaction service, a `Context.Reference` set by `Client.primary`, and the request's written tables.                                                                                                                                                                                                                                                                                                                                                                            |
| Tracing      | Every query runs in a span named per the OpenTelemetry DB conventions (`SELECT users`; rename with `Client.SpanNameGenerator`) carrying `db.operation.name`, `db.collection.name` and `effect_orm.database`; the driver's child span has `db.system.name` and `db.query.text`. Migrations run in `effect-orm.migrate`.                                                                                                                                                                                                                                              |

## Composing with `effect/sql`

Builders compile to an `effect/sql` `Statement.Fragment` and run through the driver's own compiler, so the driver numbers placeholders and binds parameters. That makes the two `sql` tags compose both ways:

```ts
const sql = yield * SqlClient.SqlClient;

// A builder inside effect/sql: as a subquery, a CTE, INSERT ... SELECT, ...
const older = yield * db.select({ id: users.id }).from(users).where(gt(users.age, 30)).toFragment();
const rows = yield * sql`SELECT name FROM users WHERE name <> ${"Dee"} AND id IN (${older})`;

// effect/sql inside a builder: fragments and identifiers are inlined, not bound.
db.select({ label: Expr.sql`${sql`upper(${"x"})`} || ${users.name}`.as(Schema.String) }).from(
  users,
);
```

`.toFragment()` is effectful because parameters are encoded with their columns' schemas. Its columns are named by selection key (`key.column` for a selected table). `toSQL()` stays as a preview.

### Raw statements: `db.execute`

`db.execute(statement, schema)` runs an effect-orm `` sql`…` `` fragment as a statement of its own, for what the builders don't cover, and decodes each row with `schema`. Without a schema it discards the rows.

```ts
const rows =
  yield *
  db.execute(
    sql`SELECT ${posts.id} AS "id" FROM "posts" WHERE ${gt(posts.views, 10)}`,
    Schema.Struct({ id: Schema.Int }),
  );
yield * db.analytics.execute(sql`REFRESH MATERIALIZED VIEW "daily"`); // with several databases
```

What a raw statement reads or writes isn't known, so it always runs on the primary, in the current transaction if there is one. It invalidates no `Reactivity` keys, doesn't count towards read-your-writes, and reports a broken constraint as a `SqlError`. A row's values are the driver's own, before any column codec.

### `Model` and `SqlModel`

A table gives the fields of an `effect/schema` `Model`, so code built on `Model.Class` and `SqlModel.makeRepository` / `makeDataLoaders` can share the table's columns:

```ts
import { Model } from "effect/schema";
import { SqlModel } from "effect/sql";

class User extends Model.Class<User>("User")(Table.modelFields(users)) {}
// User.insert: defaulted, nullable and auto-increment columns optional; User.json: DateTime as ISO text, ...
const repo =
  yield * SqlModel.makeRepository(User, { tableName: "users", spanPrefix: "User", idColumn: "id" });
```

`Table.jsonSchema(users)` is the row encoded to JSON on its own (beside `selectSchema`, `insertSchema` and `updateSchema`). `SqlModel` reads and writes columns by field name, so columns `.named()` differently from their keys need the `SqlClient`'s name transforms (`transformQueryNames` / `transformResultNames`).

### Constraint violations

Inserts, updates, deletes (and their `.returning()`, and `db.batch`) turn the database's constraint failures into typed errors: `UniqueViolation` (primary keys included), `ForeignKeyViolation`, `NotNullViolation`, `CheckViolation` and `ExclusionViolation` (Postgres). Each carries `constraint`, `table`, `schema`, `columns`, Postgres's `detail` and the original `SqlError` as `cause`. Selects keep `SqlError | EncodeError | DecodeError`.

```ts
db.insert(users)
  .values(u)
  .pipe(
    DatabaseError.mapConstraint({
      users_email_key: () => new EmailTaken({ email: u.email }),
      posts_author_id_fkey: () => new NoSuchAuthor(),
    }),
  );
// Effect<void, EmailTaken | NoSuchAuthor | ConstraintViolation | SqlError | EncodeError>
```

SQLite doesn't report constraint names, so they are looked up in the table's declaration: `users_email_key` names the same constraint on both dialects. SQLite gives no detail for foreign keys, so there `constraint` and `columns` are empty. Other failures stay `SqlError`s; retry the transient ones with `Effect.retry({ while: DatabaseError.isRetryable })`. `DatabaseError.fromSqlError(err, dialect)` classifies a raw `db.sql` error, as an `Option`.

## What the types catch

All of these are asserted in `packages/sqlite/test/types.test.ts`, either with `@ts-expect-error` or with `expectTypeOf`:

- **Scope.** `where`, `orderBy`, `groupBy`, `having` and join conditions only accept expressions over tables that are already in the query, or that a subquery `correlate`s with. A correlated subquery requires `TableNotInQuery<...>` until it is used in a query that has those tables.
- **Tables you forgot to join.** Selecting `posts.title` from `users` alone shows up as an unsatisfiable requirement, `TableNotInQuery<"posts">`, so the effect can't be run until you join `posts`.
- **Outer joins.** A left join makes the joined table's columns `Option`s, a right join the columns of every table joined before it, and a full join both; a whole table selected from the nullable side is an `Option` of its row. `count` stays a plain number, while `sum` and `max` become `Option`s. See `join-types.test.ts`.
- **Self joins.** Joining the same table twice is rejected unless you use `Table.alias`.
- **Comparisons.** Values are typed against the column, and comparing columns of different types is an error.
- **Inserts and updates.** Required columns are enforced, unknown keys are rejected, and JSON columns are typed by their schema. `set` expressions must be over the updated table.
- **No accidental full-table writes.** `update().set()` and `deleteFrom()` aren't runnable until you call `.where(...)` or `.all()`.
- **Databases.** A client only accepts tables its databases declare, a query can't join across databases, and a table declared in two databases must be addressed through `db.<name>`.
- **CTEs.** A CTE's columns are typed under its name and usable only where it is in FROM; `db.with` takes only uncorrelated subqueries with distinct names; `Query.recursive`'s `self` has the base's columns and its step must select the same fields with the same types. A CTE keeps its tables' dialect; a data-modifying CTE is typed by its `returning` and only Postgres tables have one. See `cte-types.test.ts`.
- **Writes from other tables.** `insert(...).select(query)` checks the query's fields against the table's columns: names, types, nullability and required columns. The query must be runnable on its own. After `update(...).from(...)`, `set` and `where` accept the other table's columns, and before it they don't. `deleteFrom(...).using(...)` is rejected unless the tables are Postgres tables. So is `mergeInto`, whose `WHEN` clauses each accept only the tables SQL lets them read. See `write-types.test.ts`.
- **Window functions.** A window function's result is typed (`lag` and `lead` are nullable unless given a default of the same type) and it can't be used in `where`, `groupBy`, `having` or a join condition. The window's own columns must be in the query. DISTINCT aggregates have no `.over`. See `window-types.test.ts`.
- **Dialects.** A table knows its dialect from its column types (`Pg.Column.*` or `Sqlite.Column.*`). Postgres-only syntax (`Search`, `Postgis`, typed functions, array operators, `selectDistinctOn`, lateral joins, row locks, `intersectAll`/`exceptAll`) is rejected in a query over SQLite tables, and SQLite-only syntax (`Sqlite.Json` and the extension modules: `Fts5`, `Rtree`, `Geopoly`, `SqliteVec`, `Sqlean`, `MathFunctions`...) in one over Postgres tables. Virtual tables are SQLite's. A misplaced expression in `where`, `set` or an index fails where it is written; in a selection or a clause, the query requires `TableNotInQuery<"(Postgres only)">` and can't be run. A table of only core columns is portable and accepts standard SQL alone; a query that joins it to a Postgres table accepts Postgres syntax. See `dialect-types.test.ts`.
- **Views.** A view's columns are typed from its query, including nullability from left joins. A view whose selection reads a table that isn't in its query is rejected, and views can't be written to.

## Repositories

`Repository.make(db, table)` is the counterpart of `SqlModel.makeRepository` from `effect/unstable/sql`: typed CRUD by primary key, with types taken from the table.

```ts
const Users = Repository.make(db, users, { softDelete: users.deletedAt });

const ada = yield * Users.insert({ name: "Ada", email: "a@x" }); // Table.Select<typeof users>
yield * Users.update({ id: ada.id, name: "Ada L." }); // partial update by primary key
yield * Users.findById(ada.id); // fails with NoSuchElementError when missing
yield * Users.findByIdOption(ada.id); // Option
yield * Users.delete(ada.id); // sets deletedAt, because of softDelete
Users.reactiveById(ada.id); // Stream<Option<row>>, re-runs on writes to the row
```

It is built on the query builders, so it routes like them (the table's database, replicas for reads) and joins transactions: inside `db.transaction(...)`, or `sql.withTransaction` on the same `SqlClient`, its writes roll back with the rest and its reads go to the primary. Its writes invalidate `Reactivity` row keys (`{ users: [id] }`, after the commit inside a transaction), and `Users.reactiveById(id)` is a `Stream` of the row that re-runs when it changes. `insertVoid` and `updateVoid` skip reading the row back. The table needs exactly one column marked `.primaryKey()`, and `softDelete` takes a nullable timestamp column; anything else is a type error. Concurrent `findById` calls share one `WHERE id = ANY($1)` query (through `Resolver.findById`; tune with `batchSize`).

## Layout

```
packages/core     @thomasfosterau/effect-orm: dialect-neutral, depends on effect (and optionally @effect/platform-node, for the bin)
  src/Column.ts       ColumnBuilder, custom(sqlType, codec) and the portable SQL-standard columns
  src/Table.ts        Table.make / alias, row types, derived Schemas
  src/Expr.ts         typed expressions: eq, and, like, count, sum, sql`...`.as(schema), ...
  src/Query.ts        select / insert / update / delete builders, one module per statement in src/internal/query/
  src/View.ts         views typed from a query
  src/TableIndex.ts   indexes (exported as Index)
  src/SchemaObject.ts the schema object protocol, and raw objects
  src/Database.ts     Database.make declarations
  src/Client.ts       clients over several databases, with read replicas
  src/Repository.ts   Repository.make: CRUD by primary key, transaction-aware
  src/Snapshot.ts     snapshots and diffs
  src/Migration.ts    the migration engine: ordering, dependents, state table
  src/MigrationFiles.ts migration folders: generate, check, baseline, custom, applyFolder
  src/Cli.ts          the effect-orm command and defineConfig
  src/VersionCheck.ts  compares a declaration with another branch's: check --base
packages/sqlite   @thomasfosterau/effect-orm-sqlite: SQLite columns, triggers, extensions and virtual tables, migrator; the driver (@effect/sql-sqlite-node) in /Client
packages/pg       @thomasfosterau/effect-orm-pg: Postgres columns, enum/domain types, functions, triggers, roles and grants, migrator
                  (tests run on PGlite; use @effect/sql-pg or any Postgres SqlClient in production)
packages/alchemy  @thomasfosterau/effect-orm-alchemy: the EffectOrm.Schema resource (migration files) and
                  Postgres / D1 / LibSQL client bindings for Alchemy stacks
packages/planetscale  @thomasfosterau/effect-orm-planetscale: PlanetScale Postgres credentials for declared
                  roles, branches, replica routing and query tags
packages/model    @thomasfosterau/effect-orm-model: tables, CHECKs, sorting and paging from annotated Effect Schemas
packages/domain   @thomasfosterau/effect-orm-domain: effect-domain's versioned content trees on Postgres
packages/integration  one integration suite run against SQLite, PGlite and real Postgres;
                  bugs it found (now fixed) are in packages/integration/BUGS.md
```

`pnpm run build` compiles the seven library packages to `lib/`; [docs/releasing.md](docs/releasing.md) covers publishing them to npm.

## Design notes

- **Columns are NOT NULL by default**, the reverse of Drizzle. Use `.nullable()` to allow nulls.
- **SQL NULL is `Option`.** A nullable column, an outer-joined column and any expression that can be NULL read as `Option<T>` (`Schema.OptionFromNullOr`), never `T | null`. Writes take a bare value or an `Option`, and `Option.none()` writes NULL. Wire shapes that spell null themselves (a JSON document's own `null`, a `Schema.NullOr` field of `Table.fromSchema`) keep it.
- **Inserts and SQL defaults.** SQLite has no `DEFAULT` inside `VALUES`, so when rows in a batch provide different columns, the missing ones get their default inlined.
- **No relational query API for now.** There is no `findMany({ with })`. Joins go through the builder.
- **Concurrent migrations.** Postgres migrators take an advisory lock. On SQLite, the write lock serialises migrations, but a second process only reads the state once it gets the lock, so a real version would `BEGIN IMMEDIATE`.
- **Migrations run on the primary.** With several databases, provide each one's primary, e.g. `Migrator.apply(app).pipe(Effect.provideService(SqlClient.SqlClient, db.app.sql))`.

## Contributing

See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md); agents also read [AGENTS.md](AGENTS.md).

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the plan to reach Drizzle feature parity: a gap analysis against Drizzle v1, where this library differs on purpose, and phased next steps.
