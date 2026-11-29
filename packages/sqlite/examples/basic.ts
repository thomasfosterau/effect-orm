/**
 * pnpm --filter @effect-orm/sqlite example   (or: vpx packages/sqlite/examples/basic.ts)
 */
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Orm, Table } from "@effect-orm/core";
import { Column, Ddl, layer } from "../src/index.ts";

// --- Schema ----------------------------------------------------------------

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
  tags: Column.json(Schema.Array(Schema.String)).default([]),
  views: Column.integer().default(0),
});

export type User = Table.Select<typeof users>;

// --- The database service, generated from schema + relations -----------------

const makeDb = Orm.make(
  { users, posts },
  {
    users: (r) => ({ posts: r.many("posts", { from: "id", to: "authorId" }) }),
    posts: (r) => ({ author: r.one("users", { from: "authorId", to: "id" }) }),
  },
);

class Db extends Context.Service<Db, Effect.Success<typeof makeDb>>()("app/Db") {
  static readonly layer = Layer.effect(Db, makeDb);
}

// --- Program ---------------------------------------------------------------

const program = Effect.gen(function* () {
  const db = yield* Db;

  // Derived Schemas validate untrusted input before it reaches the table.
  // (`toType` drops the database encoding: validate the shape your code sees.)
  const NewUser = Schema.toType(Table.insertSchema(users));
  const body = yield* Schema.decodeUnknownEffect(NewUser)({
    name: "Ada",
    email: "ada@example.com",
    isAdmin: true,
  });
  const ada = yield* db.users.insert(body);

  yield* db.posts.insertMany([
    { authorId: ada.id, title: "Effect all the things", tags: ["effect"] },
    { authorId: ada.id, title: "Drizzle, but Effect", views: 10 },
  ]);

  const feed = yield* db.posts.findMany({
    where: { views: Orm.gte(0) },
    orderBy: { views: "desc" },
    with: { author: true },
  });
  yield* Console.log(feed.map((p) => `${p.title} by ${p.author.name} (${p.views} views)`));

  // Anything else: the sql tag, with typed column identifiers, decoded as rows.
  const popular = yield* db.posts.query(
    (c, sql) => sql`SELECT * FROM ${c.$table} WHERE ${c.views} * 2 > ${5}`,
  );
  yield* Console.log(popular.map((p) => p.title));

  // Concurrent lookups are batched into one query by SqlResolver.
  const [a, b] = yield* Effect.all([db.users.findById(ada.id), db.users.findById(ada.id)], {
    concurrency: 2,
  });
  yield* Console.log(a.name === b.name);

  // Typed errors straight from effect/sql.
  yield* db.users
    .insert({ name: "Imposter", email: "ada@example.com" })
    .pipe(Effect.catchTag("SqlError", (e) => Console.log(`Rejected: ${e.reason._tag}`)));
});

const SqlLive = layer({ filename: ":memory:" });

void Effect.runPromise(
  Effect.gen(function* () {
    yield* Ddl.create(users, posts);
    yield* program.pipe(Effect.provide(Db.layer));
  }).pipe(Effect.provide(SqlLive)),
);
