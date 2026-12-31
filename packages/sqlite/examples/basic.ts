import * as Array from "effect/Array";
/**
 * pnpm --filter @thomasfosterau/effect-orm-sqlite example   (or: vpx packages/sqlite/examples/basic.ts)
 */
import { NodeRuntime } from "@effect/platform-node";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  Client,
  count,
  Database,
  desc,
  eq,
  gt,
  Index,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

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

// --- The database, and a service holding its client ---------------------------

// A view, typed from its query, and an index. The migrator creates both.
const popularPosts = View.make("popular_posts", (queryBuilders) =>
  queryBuilders
    .select({ title: posts.title, author: users.name, views: posts.views })
    .from(posts)
    .innerJoin(users, eq(posts.authorId, users.id))
    .where(gt(posts.views, 10)),
);
const postsByAuthor = Index.make("posts_author_idx", posts, [posts.authorId]);

const app = Database.make("app", { users, posts, popularPosts, postsByAuthor });

class Db extends Context.Service<Db, Client.Client<typeof app>>()("example/Db") {
  static readonly layer = Layer.effect(Db, Client.make(app));
}

// --- Program ---------------------------------------------------------------

const program = Effect.fn("example.program")(function* () {
  const db = yield* Db;

  const inserted = yield* db
    .insert(users)
    .values([
      { name: "Ada", email: "ada@example.com", isAdmin: true },
      { name: "Bob", email: "bob@example.com" },
    ])
    .returning();
  const ada = Array.getUnsafe(inserted, 0);
  const bob = Array.getUnsafe(inserted, 1);

  yield* db.insert(posts).values([
    { authorId: ada.id, title: "Notes on the Analytical Engine", tags: ["math"], views: 120 },
    { authorId: ada.id, title: "On Bernoulli numbers", views: 30 },
    { authorId: bob.id, title: "Hello", views: 3 },
  ]);

  const popular = yield* db.select().from(popularPosts).orderBy(desc(popularPosts.views));
  yield* Console.log("popular:", popular);

  const perAuthor = yield* db
    .select({ author: users.name, posts: count(posts.id) })
    .from(users)
    .leftJoin(posts, eq(posts.authorId, users.id))
    .groupBy(users.id);
  yield* Console.log("posts per author:", perAuthor);

  yield* db
    .update(posts)
    .set({ views: sql`${posts.views} + 1`.as(Schema.Int) })
    .where(eq(posts.authorId, bob.id));

  // Typed constraint errors from effect/sql.
  yield* db
    .insert(users)
    .values({ name: "Ada again", email: "ada@example.com" })
    .pipe(
      Effect.catchTag("UniqueViolation", (uniqueViolation) =>
        Console.log("insert failed:", uniqueViolation._tag, uniqueViolation.columns),
      ),
    );
});

const main = Effect.fn("example.main")(function* () {
  const applied = yield* Migrator.apply(app);
  yield* Console.log(`migrated "${applied.database}":`, applied.statements.length, "statements");
  yield* program().pipe(Effect.provide(Db.layer));
});

NodeRuntime.runMain(main().pipe(Effect.provide(layer({ filename: ":memory:" }))));
