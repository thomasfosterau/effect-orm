/**
 * The schema the shared suites run against, built from a harness's
 * column constructors so it means the same thing on every dialect.
 */
import { assert } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Client, Database, Table } from "@thomasfosterau/effect-orm";
import type { BugId } from "./bugs.ts";
import {
  type Columns,
  type Env,
  type Harness,
  setup,
  test as registerTest,
  TIMEOUT,
} from "./harness.ts";

export const PostMeta = Schema.Struct({
  tags: Schema.Array(Schema.String),
  featured: Schema.optionalKey(Schema.Boolean),
});
/** The type `PostMeta` decodes to. */
export type PostMeta = typeof PostMeta.Type;

export const Payload = Schema.Struct({
  text: Schema.String,
  n: Schema.Finite,
  nested: Schema.Struct({ list: Schema.Array(Schema.NullOr(Schema.Finite)) }),
  isFlagged: Schema.Boolean,
});
/** The type `Payload` decodes to. */
export type Payload = typeof Payload.Type;

export const makeSchema = (c: Columns) => {
  const users = Table.make("users", {
    id: c.integer().autoIncrement(),
    name: c.text(),
    email: c.text().unique(),
    isAdmin: c.boolean().named("is_admin").default(false),
    bio: c.text().nullable(),
    age: c.integer().nullable(),
    createdAt: c.timestamp().named("created_at").defaultSql(c.nowSql),
  });

  const posts = Table.make("posts", {
    id: c.integer().autoIncrement(),
    authorId: c
      .integer()
      .named("author_id")
      .references(() => users.id),
    title: c.text(),
    status: c.literals(["draft", "published", "archived"]).default("draft"),
    views: c.integer().default(0),
    rating: c.real().nullable(),
    reviewerId: c
      .integer()
      .named("reviewer_id")
      .nullable()
      .references(() => users.id),
  });

  const comments = Table.make("comments", {
    id: c.integer().autoIncrement(),
    postId: c
      .integer()
      .named("post_id")
      .references(() => posts.id),
    authorId: c
      .integer()
      .named("author_id")
      .references(() => users.id),
    body: c.text(),
    createdAt: c
      .timestamp()
      .named("created_at")
      .defaultFn(() => DateTime.nowUnsafe()),
  });

  /** One column per type, for round-trip tests. */
  const samples = Table.make("samples", {
    id: c.integer().autoIncrement(),
    int: c.integer().nullable(),
    real: c.real().nullable(),
    text: c.text().nullable(),
    bool: c.boolean().nullable(),
    ts: c.timestamp().nullable(),
    choice: c.literals(["a", "b", "c"]).nullable(),
  });

  /** Defaults of every kind, on a table where every column is optional. */
  const defaults = Table.make("defaults", {
    id: c.integer().autoIncrement(),
    int: c.integer().default(7),
    text: c.text().default("it's"),
    bool: c.boolean().default(true),
    real: c.real().default(1.5),
    sqlTs: c.timestamp().named("sql_ts").defaultSql(c.nowSql),
    fnText: c
      .text()
      .named("fn_text")
      .defaultFn(() => `fn-${++counter}`),
    maybe: c.text().nullable(),
  });

  /**
   * JSON lives in its own table, so a JSON bug on one driver fails the JSON
   * tests rather than every test that seeds posts.
   */
  const documents = Table.make("documents", {
    id: c.integer().autoIncrement(),
    payload: c.json(Payload).nullable(),
    meta: c.json(PostMeta).default({ tags: ["x"], featured: true }),
    list: c.json(Schema.Array(Schema.Finite)).nullable(),
  });

  const app = Database.make("app", { users, posts, comments, samples, defaults, documents });
  return { users, posts, comments, samples, defaults, documents, app };
};

let counter = 0;

export type AppSchema = ReturnType<typeof makeSchema>;
export type Db = Client.Client<AppSchema["app"]>;

/** Ada, Bob, Cy and Dee, with five posts and three comments. */
export const seed = (s: AppSchema, db: Db) =>
  Effect.gen(function* () {
    const [ada, bob, cy, dee] = yield* db
      .insert(s.users)
      .values([
        { name: "Ada", email: "ada@example.com", isAdmin: true, bio: "Mathematician", age: 36 },
        { name: "Bob", email: "bob@example.com", age: 25 },
        { name: "Cy", email: "cy@example.com", bio: "hi" },
        { name: "Dee", email: "dee@example.com", age: 41 },
      ])
      .returning();
    assert.isDefined(ada);
    assert.isDefined(bob);
    assert.isDefined(cy);
    assert.isDefined(dee);
    const [effect, , hello] = yield* db
      .insert(s.posts)
      .values([
        {
          authorId: ada.id,
          title: "Effect",
          status: "published",
          views: 100,
          rating: 4.5,
        },
        { authorId: ada.id, title: "Drizzle", views: 10, reviewerId: bob.id },
        { authorId: bob.id, title: "Hello world", status: "published", rating: 3 },
        { authorId: cy.id, title: "Prisma", views: 50, rating: 4 },
        { authorId: ada.id, title: "SQL", status: "published", views: 30, rating: 5 },
      ])
      .returning();
    assert.isDefined(effect);
    assert.isDefined(hello);
    yield* db.insert(s.comments).values([
      { postId: effect.id, authorId: bob.id, body: "Nice" },
      { postId: effect.id, authorId: cy.id, body: "+1" },
      { postId: hello.id, authorId: ada.id, body: "Welcome" },
    ]);

    return { ada: ada, bob: bob, cy: cy, dee: dee };
  });

/**
 * `test(name, (db, s) => effect, bugs?)`: a fresh database per test,
 * migrated to the shared schema, with a client for it. `seeded` also runs
 * `seed` first. `bugs` lists the known bugs (bugs.ts) the test hits.
 */
export const fixture = (h: Harness) => {
  const s = makeSchema(h.columns);
  const test = <A, E>(
    name: string,
    f: (db: Db, s: AppSchema) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) => registerTest(h, name, () => Effect.flatMap(setup(h, s.app), (db) => f(db, s)), bugs);
  const seeded = <A, E>(
    name: string,
    f: (
      db: Db,
      s: AppSchema,
      people: Effect.Success<ReturnType<typeof seed>>,
    ) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) => test(name, (db) => Effect.flatMap(seed(s, db), (people) => f(db, s, people)), bugs);
  return { ...s, schema: s, test, seeded };
};

export { TIMEOUT };
