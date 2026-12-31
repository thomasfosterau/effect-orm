/**
 * Writes that read other tables: `insert(...).select(query)`,
 * `update(...).from(...)` and (Postgres) `deleteFrom(...).using(...)`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { and, asc, count, eq } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

export const writesFrom = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("writes from other tables", () => {
    seeded("insert(...).select(query) inserts the query's rows", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.samples)
          .select(
            db
              .select({ text: state.posts.title, int: state.posts.views, real: state.posts.rating })
              .from(state.posts)
              .where(eq(state.posts.status, "published")),
          )
          .returning({ text: state.samples.text, int: state.samples.int });
        expect(
          Array.sort(
            rows,
            Order.mapInput(Order.String, (result: (typeof rows)[number]) =>
              Option.getOrElse(result.text, () => ""),
            ),
          ),
        ).toEqual([
          { text: Option.some("Effect"), int: Option.some(100) },
          { text: Option.some("Hello world"), int: Option.some(0) },
          { text: Option.some("SQL"), int: Option.some(30) },
        ]);
        const all = yield* db.select({ n: count() }).from(state.samples).one();
        expect(all.n).toBe(3);
      }),
    );

    seeded("insert(...).select(...) with whole rows and ON CONFLICT", (db, state) =>
      Effect.gen(function* () {
        // Every row conflicts on its primary key: nothing is inserted.
        // (SQLite needs a WHERE in the SELECT here; it is added.)
        yield* db.insert(state.users).select(db.select().from(state.users)).onConflictDoNothing();
        const after = yield* db.select({ n: count() }).from(state.users).one();
        expect(after.n).toBe(4);
        // A column with a defaultFn must be selected: the database can't run it.
        expect(() =>
          db
            .insert(state.comments)
            .select(
              db
                .select({
                  postId: state.posts.id,
                  authorId: state.posts.authorId,
                  body: state.posts.title,
                })
                .from(state.posts),
            )
            .toSQL(),
        ).toThrow("defaultFn");
      }),
    );

    seeded("update(...).from(...) sets columns from another table", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .update(state.posts)
          .from(state.users)
          .set({ title: state.users.name, reviewerId: state.users.id })
          .where(and(eq(state.posts.authorId, state.users.id), eq(state.posts.status, "draft")));
        const rows = yield* db
          .select({
            title: state.posts.title,
            reviewer: state.posts.reviewerId,
            author: state.posts.authorId,
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.title)).toEqual(["Effect", "Ada", "Hello world", "Cy", "SQL"]);
        expect(rows.map((row) => Option.contains(row.reviewer, row.author))).toEqual([
          false,
          true,
          false,
          true,
          false,
        ]);
      }),
    );

    seeded("update(...).from(...).returning() returns the target's columns", (db, state) =>
      Effect.gen(function* () {
        // posts and users share `id`, which must not be ambiguous in RETURNING.
        const rows = yield* db
          .update(state.posts)
          .from(state.users)
          .set({ title: state.users.name })
          .where(and(eq(state.posts.authorId, state.users.id), eq(state.posts.status, "draft")))
          .returning();
        expect(
          Array.sort(
            rows.map((row) => row.title),
            Order.String,
          ),
        ).toEqual(["Ada", "Cy"]);
        const ids = yield* db
          .update(state.posts)
          .from(state.users)
          .set({ views: 1 })
          .where(and(eq(state.posts.authorId, state.users.id), eq(state.users.name, "Bob")))
          .returning({ id: state.posts.id });
        const bobs = yield* db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(eq(state.posts.views, 1));
        expect(ids).toEqual(bobs);
      }),
    );

    seeded("update(...).from(subquery) reads an aggregate per row", (db, state) =>
      Effect.gen(function* () {
        const totals = db
          .select({ authorId: state.posts.authorId, n: count() })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .as("totals");
        yield* db
          .update(state.users)
          .from(totals)
          .set({ age: totals.n })
          .where(eq(state.users.id, totals.authorId));
        const ages = yield* db
          .select({ name: state.users.name, age: state.users.age })
          .from(state.users)
          .orderBy(asc(state.users.id));
        expect(ages).toEqual([
          { name: "Ada", age: Option.some(3) },
          { name: "Bob", age: Option.some(1) },
          { name: "Cy", age: Option.some(1) },
          { name: "Dee", age: Option.some(41) },
        ]);
      }),
    );

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      seeded(
        "deleteFrom(...).using(...) deletes rows matching another table (Postgres)",
        (db, state) =>
          Effect.gen(function* () {
            const comments = Pg.Table.of(state.comments);
            const users = Pg.Table.of(state.users);
            const gone = yield* db
              .deleteFrom(comments)
              .using(users)
              .where(and(eq(comments.authorId, users.id), eq(users.name, "Bob")))
              .returning({ body: comments.body });
            expect(gone).toEqual([{ body: "Nice" }]);
            const left = yield* db.select({ n: count() }).from(comments).one();
            expect(left.n).toBe(2);
          }),
      );

      seeded(
        "deleteFrom(...).using(...).returning() returns the target's columns (Postgres)",
        (db, state) =>
          Effect.gen(function* () {
            const comments = Pg.Table.of(state.comments);
            const users = Pg.Table.of(state.users);
            const where = and(eq(comments.authorId, users.id), eq(users.name, "Bob"));
            const ids = yield* db
              .deleteFrom(comments)
              .using(users)
              .where(where)
              .returning({ id: comments.id });
            expect(ids).toHaveLength(1);
            const rest = yield* db
              .deleteFrom(comments)
              .using(users)
              .where(eq(comments.authorId, users.id))
              .returning();
            expect(
              Array.sort(
                rest.map((result) => result.body),
                Order.String,
              ),
            ).toEqual(["+1", "Welcome"]);
          }),
      );
    });
  });
};
