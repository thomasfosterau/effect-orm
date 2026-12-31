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

export const makeSchema = (columns: Columns) => {
  const users = Table.make("users", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
    email: columns.text().unique(),
    isAdmin: columns.boolean().named("is_admin").default(false),
    bio: columns.text().nullable(),
    age: columns.integer().nullable(),
    createdAt: columns.timestamp().named("created_at").defaultSql(columns.nowSql),
  });

  const posts = Table.make("posts", {
    id: columns.integer().autoIncrement(),
    authorId: columns
      .integer()
      .named("author_id")
      .references(() => users.id),
    title: columns.text(),
    status: columns.literals(["draft", "published", "archived"]).default("draft"),
    views: columns.integer().default(0),
    rating: columns.real().nullable(),
    reviewerId: columns
      .integer()
      .named("reviewer_id")
      .nullable()
      .references(() => users.id),
  });

  const comments = Table.make("comments", {
    id: columns.integer().autoIncrement(),
    postId: columns
      .integer()
      .named("post_id")
      .references(() => posts.id),
    authorId: columns
      .integer()
      .named("author_id")
      .references(() => users.id),
    body: columns.text(),
    createdAt: columns
      .timestamp()
      .named("created_at")
      .defaultFn(() => DateTime.nowUnsafe()),
  });

  /** One column per type, for round-trip tests. */
  const samples = Table.make("samples", {
    id: columns.integer().autoIncrement(),
    int: columns.integer().nullable(),
    real: columns.real().nullable(),
    text: columns.text().nullable(),
    bool: columns.boolean().nullable(),
    ts: columns.timestamp().nullable(),
    choice: columns.literals(["a", "b", "c"]).nullable(),
  });

  /** Defaults of every kind, on a table where every column is optional. */
  const defaults = Table.make("defaults", {
    id: columns.integer().autoIncrement(),
    int: columns.integer().default(7),
    text: columns.text().default("it's"),
    bool: columns.boolean().default(true),
    real: columns.real().default(1.5),
    sqlTs: columns.timestamp().named("sql_ts").defaultSql(columns.nowSql),
    fnText: columns
      .text()
      .named("fn_text")
      .defaultFn(() => `fn-${++counter}`),
    maybe: columns.text().nullable(),
  });

  /**
   * JSON lives in its own table, so a JSON bug on one driver fails the JSON
   * tests rather than every test that seeds posts.
   */
  const documents = Table.make("documents", {
    id: columns.integer().autoIncrement(),
    payload: columns.json(Payload).nullable(),
    meta: columns.json(PostMeta).default({ tags: ["x"], featured: true }),
    list: columns.json(Schema.Array(Schema.Finite)).nullable(),
  });

  const app = Database.make("app", { users, posts, comments, samples, defaults, documents });
  return { users, posts, comments, samples, defaults, documents, app };
};

let counter = 0;

export type AppSchema = ReturnType<typeof makeSchema>;
export type Db = Client.Client<AppSchema["app"]>;

/** Ada, Bob, Cy and Dee, with five posts and three comments. */
export const seed = (state: AppSchema, db: Db) =>
  Effect.gen(function* () {
    const [ada, bob, cy, dee] = yield* db
      .insert(state.users)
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
      .insert(state.posts)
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
    yield* db.insert(state.comments).values([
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
  const schema = makeSchema(h.columns);
  const test = <A, E>(
    name: string,
    transform: (db: Db, s: AppSchema) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    registerTest(
      h,
      name,
      () => Effect.flatMap(setup(h, schema.app), (db) => transform(db, schema)),
      bugs,
    );
  const seeded = <A, E>(
    name: string,
    transform: (
      db: Db,
      s: AppSchema,
      people: Effect.Success<ReturnType<typeof seed>>,
    ) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    test(
      name,
      (db) => Effect.flatMap(seed(schema, db), (people) => transform(db, schema, people)),
      bugs,
    );
  return { ...schema, schema, test, seeded };
};

export { TIMEOUT };
