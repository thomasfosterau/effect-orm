/**
 * Reactivity: builder writes invalidate their table's keys (row keys too
 * when the statement pins primary key values), transactions defer that to
 * the commit and drop it on rollback, and `.reactive()` selects re-run on
 * invalidation.
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { assert, describe, expect } from "vite-plus/test";
import { Client, count, Database, eq, exists, inArray, View } from "@thomasfosterau/effect-orm";
import { type Harness, setup, test as registerTest } from "../harness.ts";
import { fixture, makeSchema } from "../schema.ts";
import * as Record from "effect/Record";

/** Count the invalidations of each key, synchronously as they happen. */
const listen = (...keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const reactivity = yield* Reactivity.Reactivity;
    const counts: globalThis.Record<string, number> = Record.fromEntries(
      keys.map((key) => [key, 0]),
    );
    yield* Effect.forEach(
      keys,
      (key) => {
        const cancel = reactivity.registerUnsafe([key], () => {
          counts[key] = (counts[key] ?? 0) + 1;
        });
        return Effect.addFinalizer(() => Effect.sync(cancel));
      },
      { concurrency: 1, discard: true },
    );

    return counts;
  });

export const reactivity = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("reactivity", () => {
    test("a reactive select re-runs after builder writes to its table", (db, state) =>
      Effect.gen(function* () {
        const results = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .reactiveMailbox();
        expect(yield* Queue.take(results)).toEqual([]);

        yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
        expect(yield* Queue.take(results)).toEqual([{ name: "Ada" }]);

        yield* db.update(state.users).set({ name: "Ada L." }).where(eq(state.users.name, "Ada"));
        expect(yield* Queue.take(results)).toEqual([{ name: "Ada L." }]);

        const [bob] = yield* db
          .insert(state.users)
          .values({ name: "Bob", email: "b@x" })
          .returning({ id: state.users.id });
        assert.isDefined(bob);
        expect((yield* Queue.take(results)).length).toBe(2);

        yield* db.deleteFrom(state.users).where(eq(state.users.id, bob.id)).returning();
        expect(yield* Queue.take(results)).toEqual([{ name: "Ada L." }]);
      }));

    test(".reactive() is a stream of results", (db, state) =>
      Effect.gen(function* () {
        // Each write waits for the result before it, so none lands before
        // the initial query or coalesces with the next.
        const seen = yield* Queue.unbounded<number>();
        const counts = db
          .select({ n: count() })
          .from(state.users)
          .reactive()
          .pipe(
            Stream.map((rows) => Array.getUnsafe(rows, 0).n),
            Stream.tap((total) => Queue.offer(seen, total)),
            Stream.take(3),
            Stream.runCollect,
          );
        const writes = Effect.fn("writes")(function* () {
          yield* Queue.take(seen);
          yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
          yield* Queue.take(seen);
          yield* db.insert(state.users).values({ name: "Bob", email: "b@x" });
        });
        const [collected] = yield* Effect.all([counts, writes()], { concurrency: 2 });
        expect(collected).toEqual([0, 1, 2]);
      }));

    seeded("a reactive join re-runs after a write to any table it reads", (db, state, { ada }) =>
      Effect.gen(function* () {
        const results = yield* db
          .select({ title: state.posts.title, author: state.users.name })
          .from(state.posts)
          .innerJoin(state.users, eq(state.posts.authorId, state.users.id))
          .where(eq(state.posts.title, "Effect"))
          .reactiveMailbox();
        expect(yield* Queue.take(results)).toEqual([{ title: "Effect", author: "Ada" }]);
        yield* db.update(state.users).set({ name: "Ada L." }).where(eq(state.users.id, ada.id));
        expect(yield* Queue.take(results)).toEqual([{ title: "Effect", author: "Ada L." }]);
      }),
    );

    seeded(
      "a reactive select re-runs after a write to a table its subquery reads",
      (db, state, { dee }) =>
        Effect.gen(function* () {
          const results = yield* db
            .select({ name: state.users.name })
            .from(state.users)
            .where(
              exists(
                db
                  .select()
                  .from(state.posts)
                  .correlate(state.users)
                  .where(eq(state.posts.authorId, state.users.id)),
              ),
            )
            .orderBy(state.users.id)
            .reactiveMailbox();
          expect((yield* Queue.take(results)).map((result) => result.name)).toEqual([
            "Ada",
            "Bob",
            "Cy",
          ]);
          yield* db.insert(state.posts).values({ authorId: dee.id, title: "Dee's" });
          expect((yield* Queue.take(results)).map((result) => result.name)).toEqual([
            "Ada",
            "Bob",
            "Cy",
            "Dee",
          ]);
        }),
    );

    test("writes to other tables do not invalidate", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users", "posts");
        yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
        expect(counts).toEqual({ users: 1, posts: 0 });
      }));

    test("writes in db.batch invalidate once the batch succeeds", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users", "posts");
        yield* db.batch([
          db.insert(state.users).values({ name: "Ada", email: "a@x" }),
          db.update(state.users).set({ age: 1 }).all().returning({ id: state.users.id }),
          db.select({ n: count() }).from(state.posts),
        ]);
        expect(counts).toEqual({ users: 2, posts: 0 });
      }));

    test("writes in a transaction invalidate once it commits", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users");
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
            yield* db.update(state.users).set({ age: 1 }).all();
            expect(counts.users).toBe(0);
          }),
        );
        expect(counts.users).toBe(2);
      }));

    test("a rolled-back write does not invalidate or re-run a reactive select", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users");
        const results = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .reactiveMailbox();
        expect(yield* Queue.take(results)).toEqual([]);

        yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
              return yield* Effect.fail("rollback" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(counts.users).toBe(0);

        // The next result comes from the next committed write, not the rollback.
        yield* db.insert(state.users).values({ name: "Bob", email: "b@x" });
        expect(yield* Queue.take(results)).toEqual([{ name: "Bob" }]);
        expect(yield* Queue.size(results)).toBe(0);
      }));

    test("a rolled-back savepoint drops its invalidations; the commit keeps the rest", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users", "posts");
        yield* db.transaction(
          Effect.gen(function* () {
            const [ada] = yield* db
              .insert(state.users)
              .values({ name: "Ada", email: "a@x" })
              .returning();
            assert.isDefined(ada);
            yield* db
              .transaction(
                Effect.gen(function* () {
                  yield* db.insert(state.posts).values({ authorId: ada.id, title: "t" });
                  return yield* Effect.fail("inner" as const);
                }),
              )
              .pipe(Effect.ignore);
          }),
        );
        expect(counts).toEqual({ users: 1, posts: 0 });
      }));

    seeded("writes that pin primary keys invalidate those rows", (db, state, { ada, bob, cy }) =>
      Effect.gen(function* () {
        const rows = [ada.id, bob.id, cy.id].map((id) => `users:${id}`);
        const counts = yield* listen("users", ...rows);
        const seen = () => rows.map((row) => counts[row]);

        yield* db.update(state.users).set({ age: 1 }).where(eq(state.users.id, ada.id));
        expect(seen()).toEqual([1, 0, 0]);

        yield* db
          .update(state.users)
          .set({ age: 2 })
          .where(eq(state.users.age, 1))
          .where(inArray(state.users.id, [bob.id, cy.id]));
        expect(seen()).toEqual([1, 1, 1]);

        // Not pinned: only the table key.
        yield* db.update(state.users).set({ age: 3 }).where(eq(state.users.name, "Ada"));
        yield* db.update(state.users).set({ age: 4 }).all();
        expect(seen()).toEqual([1, 1, 1]);

        yield* db.deleteFrom(state.comments).all();
        yield* db.deleteFrom(state.posts).all();
        yield* db.deleteFrom(state.users).where(eq(state.users.id, cy.id)).returning();
        expect(seen()).toEqual([1, 1, 2]);

        yield* db.insert(state.users).values({ id: 99, name: "Zed", email: "z@x" });
        expect(counts.users).toBe(6);
      }),
    );

    test("inserts that give the primary key invalidate those rows", (db, state) =>
      Effect.gen(function* () {
        const counts = yield* listen("users:7", "users:8");
        yield* db.insert(state.users).values([
          { id: 7, name: "Ada", email: "a@x" },
          { id: 8, name: "Bob", email: "b@x" },
        ]);
        expect(counts).toEqual({ "users:7": 1, "users:8": 1 });
      }));

    seeded("a reactive select can listen to row keys", (db, state, { ada, bob }) =>
      Effect.gen(function* () {
        const results = yield* db
          .select({ age: state.users.age })
          .from(state.users)
          .where(eq(state.users.id, ada.id))
          .reactiveMailbox({ keys: [`users:${ada.id}`] });
        expect(yield* Queue.take(results)).toEqual([{ age: Option.some(36) }]);
        yield* db
          .update(state.users)
          .set({ age: Option.some(99) })
          .where(eq(state.users.id, bob.id));
        yield* db
          .update(state.users)
          .set({ age: Option.some(37) })
          .where(eq(state.users.id, ada.id));
        expect(yield* Queue.take(results)).toEqual([{ age: Option.some(37) }]);
        expect(yield* Queue.size(results)).toBe(0);
      }),
    );
  });

  describe("reactivity: views and clients", () => {
    const schema = makeSchema(h.columns);
    const titles = View.make("post_titles", (queryBuilders) =>
      queryBuilders
        .select({ title: schema.posts.title, author: schema.users.name })
        .from(schema.posts)
        .innerJoin(schema.users, eq(schema.posts.authorId, schema.users.id)),
    );
    const named = View.make("named_titles", (queryBuilders) =>
      queryBuilders.select({ title: titles.title }).from(titles),
    );
    const app = Database.make("app", { users: schema.users, posts: schema.posts, titles, named });

    registerTest(h, "a reactive select from a view re-runs on writes to the tables it reads", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const results = yield* db.select().from(named).reactiveMailbox();
        expect(yield* Queue.take(results)).toEqual([]);
        const [ada] = yield* db
          .insert(schema.users)
          .values({ name: "Ada", email: "a@x" })
          .returning();
        assert.isDefined(ada);
        expect(yield* Queue.take(results)).toEqual([]);
        yield* db.insert(schema.posts).values({ authorId: ada.id, title: "Effect" });
        expect(yield* Queue.take(results)).toEqual([{ title: "Effect" }]);
      }),
    );

    registerTest(
      h,
      "without Reactivity in the environment, clients over one SqlClient share one",
      () =>
        Effect.gen(function* () {
          yield* setup(h, app);
          const sql = yield* SqlClient.SqlClient;
          // An empty environment: no Reactivity service.
          const make = Client.make(Client.connect(app, { primary: Effect.succeed(sql) })).pipe(
            Effect.provideContext(Context.empty()),
          );
          const reader = yield* make;
          const writer = yield* make;
          const results = yield* reader.select({ n: count() }).from(schema.users).reactiveMailbox();
          expect(yield* Queue.take(results)).toEqual([{ n: 0 }]);
          yield* writer.insert(schema.users).values({ name: "Ada", email: "a@x" });
          expect(yield* Queue.take(results)).toEqual([{ n: 1 }]);
        }),
    );
    test("a RETURNING write invalidates the returned rows' keys", (db, defs) =>
      Effect.gen(function* () {
        const counts = yield* listen("users", "users:1", "users:2");
        // The id is generated, so only the returned row names it.
        yield* db.insert(defs.users).values({ name: "Ada", email: "a@x" }).returning();
        expect(counts).toEqual({ users: 1, "users:1": 1, "users:2": 0 });
        // Without the whole row there is no id to go on: table only.
        yield* db
          .insert(defs.users)
          .values({ name: "Bob", email: "b@x" })
          .returning({ n: defs.users.name });
        expect(counts).toEqual({ users: 2, "users:1": 1, "users:2": 0 });
        // An update by another column names the rows it returns.
        yield* db
          .update(defs.users)
          .set({ bio: "hi" })
          .where(eq(defs.users.name, "Bob"))
          .returning();
        expect(counts).toEqual({ users: 3, "users:1": 1, "users:2": 1 });
      }));
  });
};
