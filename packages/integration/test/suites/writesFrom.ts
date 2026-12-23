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
    seeded("insert(...).select(query) inserts the query's rows", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.samples)
          .select(
            db
              .select({ text: s.posts.title, int: s.posts.views, real: s.posts.rating })
              .from(s.posts)
              .where(eq(s.posts.status, "published")),
          )
          .returning({ text: s.samples.text, int: s.samples.int });
        expect(
          Array.sort(
            rows,
            Order.mapInput(Order.String, (r: (typeof rows)[number]) =>
              Option.getOrElse(r.text, () => ""),
            ),
          ),
        ).toEqual([
          { text: Option.some("Effect"), int: Option.some(100) },
          { text: Option.some("Hello world"), int: Option.some(0) },
          { text: Option.some("SQL"), int: Option.some(30) },
        ]);
        const all = yield* db.select({ n: count() }).from(s.samples).one();
        expect(all.n).toBe(3);
      }),
    );

    seeded("insert(...).select(...) with whole rows and ON CONFLICT", (db, s) =>
      Effect.gen(function* () {
        // Every row conflicts on its primary key: nothing is inserted.
        // (SQLite needs a WHERE in the SELECT here; it is added.)
        yield* db.insert(s.users).select(db.select().from(s.users)).onConflictDoNothing();
        const after = yield* db.select({ n: count() }).from(s.users).one();
        expect(after.n).toBe(4);
        // A column with a defaultFn must be selected: the database can't run it.
        expect(() =>
          db
            .insert(s.comments)
            .select(
              db
                .select({ postId: s.posts.id, authorId: s.posts.authorId, body: s.posts.title })
                .from(s.posts),
            )
            .toSQL(),
        ).toThrow("defaultFn");
      }),
    );

    seeded("update(...).from(...) sets columns from another table", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .update(s.posts)
          .from(s.users)
          .set({ title: s.users.name, reviewerId: s.users.id })
          .where(and(eq(s.posts.authorId, s.users.id), eq(s.posts.status, "draft")));
        const rows = yield* db
          .select({ title: s.posts.title, reviewer: s.posts.reviewerId, author: s.posts.authorId })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.title)).toEqual(["Effect", "Ada", "Hello world", "Cy", "SQL"]);
        expect(rows.map((r) => Option.contains(r.reviewer, r.author))).toEqual([
          false,
          true,
          false,
          true,
          false,
        ]);
      }),
    );

    seeded("update(...).from(...).returning() returns the target's columns", (db, s) =>
      Effect.gen(function* () {
        // posts and users share `id`, which must not be ambiguous in RETURNING.
        const rows = yield* db
          .update(s.posts)
          .from(s.users)
          .set({ title: s.users.name })
          .where(and(eq(s.posts.authorId, s.users.id), eq(s.posts.status, "draft")))
          .returning();
        expect(
          Array.sort(
            rows.map((r) => r.title),
            Order.String,
          ),
        ).toEqual(["Ada", "Cy"]);
        const ids = yield* db
          .update(s.posts)
          .from(s.users)
          .set({ views: 1 })
          .where(and(eq(s.posts.authorId, s.users.id), eq(s.users.name, "Bob")))
          .returning({ id: s.posts.id });
        const bobs = yield* db.select({ id: s.posts.id }).from(s.posts).where(eq(s.posts.views, 1));
        expect(ids).toEqual(bobs);
      }),
    );

    seeded("update(...).from(subquery) reads an aggregate per row", (db, s) =>
      Effect.gen(function* () {
        const totals = db
          .select({ authorId: s.posts.authorId, n: count() })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .as("totals");
        yield* db
          .update(s.users)
          .from(totals)
          .set({ age: totals.n })
          .where(eq(s.users.id, totals.authorId));
        const ages = yield* db
          .select({ name: s.users.name, age: s.users.age })
          .from(s.users)
          .orderBy(asc(s.users.id));
        expect(ages).toEqual([
          { name: "Ada", age: Option.some(3) },
          { name: "Bob", age: Option.some(1) },
          { name: "Cy", age: Option.some(1) },
          { name: "Dee", age: Option.some(41) },
        ]);
      }),
    );

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      seeded("deleteFrom(...).using(...) deletes rows matching another table (Postgres)", (db, s) =>
        Effect.gen(function* () {
          const comments = Pg.Table.of(s.comments);
          const users = Pg.Table.of(s.users);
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
        (db, s) =>
          Effect.gen(function* () {
            const comments = Pg.Table.of(s.comments);
            const users = Pg.Table.of(s.users);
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
                rest.map((r) => r.body),
                Order.String,
              ),
            ).toEqual(["+1", "Welcome"]);
          }),
      );
    });
  });
};
