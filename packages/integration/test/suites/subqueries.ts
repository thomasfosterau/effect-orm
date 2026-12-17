/**
 * Subqueries: `exists` / `notExists`, `inArray` / `notInArray` over a
 * subquery, scalar subqueries, subqueries in FROM and joins, correlated
 * subqueries in UPDATE and DELETE, and views defined with subqueries.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import {
  count,
  Database,
  desc,
  eq,
  exists,
  gt,
  inArray,
  max,
  notExists,
  notInArray,
  scalar,
  sql,
  View,
} from "@thomasfosterau/effect-orm";
import { SqlBoolean } from "@thomasfosterau/effect-orm/Expr";
import { type Harness, setup, test as registerTest } from "../harness.ts";
import { fixture, makeSchema, seed } from "../schema.ts";

export const subqueries = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("subqueries", () => {
    seeded("exists over a correlated subquery", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(
            exists(
              db
                .select()
                .from(s.comments)
                .correlate(s.posts)
                .where(eq(s.comments.postId, s.posts.id)),
            ),
          )
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.title)).toEqual(["Effect", "Hello world"]);
      }),
    );

    seeded("notExists, with parameters inside and outside the subquery", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(
            notExists(
              db
                .select({ id: s.posts.id })
                .from(s.posts)
                .correlate(s.users)
                .where(eq(s.posts.authorId, s.users.id))
                .where(eq(s.posts.status, "published")),
            ),
          )
          .where(gt(s.users.id, 1))
          .orderBy(s.users.id);
        // Ada and Bob have published posts; Ada is filtered out by id anyway.
        expect(rows.map((r) => r.name)).toEqual(["Cy", "Dee"]);
      }),
    );

    seeded("inArray and notInArray over a one-field subquery", (db, s) =>
      Effect.gen(function* () {
        const commenters = db.select({ id: s.comments.authorId }).from(s.comments);
        const yes = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(inArray(s.users.id, commenters))
          .orderBy(s.users.id);
        expect(yes.map((r) => r.name)).toEqual(["Ada", "Bob", "Cy"]);
        const no = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(notInArray(s.users.id, commenters))
          .orderBy(s.users.id);
        expect(no.map((r) => r.name)).toEqual(["Dee"]);
      }),
    );

    seeded("a scalar subquery in a selection, NULL when it finds no row", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            title: s.posts.title,
            comments: scalar(
              db
                .select({ n: count() })
                .from(s.comments)
                .correlate(s.posts)
                .where(eq(s.comments.postId, s.posts.id)),
            ),
            first: scalar(
              db
                .select({ body: s.comments.body })
                .from(s.comments)
                .correlate(s.posts)
                .where(eq(s.comments.postId, s.posts.id))
                .orderBy(s.comments.id)
                .limit(1),
            ),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows).toEqual([
          { title: "Effect", comments: Option.some(2), first: Option.some("Nice") },
          { title: "Drizzle", comments: Option.some(0), first: Option.none() },
          { title: "Hello world", comments: Option.some(1), first: Option.some("Welcome") },
          { title: "Prisma", comments: Option.some(0), first: Option.none() },
          { title: "SQL", comments: Option.some(0), first: Option.none() },
        ]);
      }),
    );

    seeded("a scalar subquery compared in a filter", (db, s) =>
      Effect.gen(function* () {
        const busiest = scalar(db.select({ v: max(s.posts.views) }).from(s.posts));
        const rows = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(eq(s.posts.views, busiest));
        expect(rows).toEqual([{ title: "Effect" }]);
      }),
    );

    seeded("a grouped subquery joined under an alias", (db, s) =>
      Effect.gen(function* () {
        const top = db
          .select({ authorId: s.posts.authorId, views: max(s.posts.views) })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .as("top");
        const rows = yield* db
          .select({ name: s.users.name, views: top.views })
          .from(s.users)
          .innerJoin(top, eq(top.authorId, s.users.id))
          .orderBy(desc(top.views));
        expect(rows).toEqual([
          { name: "Ada", views: Option.some(100) },
          { name: "Cy", views: Option.some(50) },
          { name: "Bob", views: Option.some(0) },
        ]);
      }),
    );

    seeded("selecting from a subquery, with its parameters", (db, s) =>
      Effect.gen(function* () {
        const published = db
          .select({ id: s.posts.id, title: s.posts.title, views: s.posts.views })
          .from(s.posts)
          .where(eq(s.posts.status, "published"))
          .as("published");
        const rows = yield* db
          .select()
          .from(published)
          .where(gt(published.views, 0))
          .orderBy(published.id);
        expect(rows).toEqual([
          { id: 1, title: "Effect", views: 100 },
          { id: 5, title: "SQL", views: 30 },
        ]);
        const [n] = yield* db.select({ n: count() }).from(published);
        expect(n).toEqual({ n: 3 });
      }),
    );

    seeded("a subquery interpolated in sql``", (db, s) =>
      Effect.gen(function* () {
        const sub = db
          .select({ id: s.comments.id })
          .from(s.comments)
          .correlate(s.posts)
          .where(eq(s.comments.postId, s.posts.id));
        const rows = yield* db
          .select({ id: s.posts.id })
          .from(s.posts)
          .where(sql`EXISTS ${sub}`.mapWith(SqlBoolean))
          .orderBy(s.posts.id);
        expect(rows).toEqual([{ id: 1 }, { id: 3 }]);
      }),
    );

    seeded("correlated subqueries in UPDATE and DELETE", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .update(s.posts)
          .set({ views: 0 })
          .where(
            notExists(
              db
                .select()
                .from(s.comments)
                .correlate(s.posts)
                .where(eq(s.comments.postId, s.posts.id)),
            ),
          );
        const views = yield* db.select({ views: s.posts.views }).from(s.posts).orderBy(s.posts.id);
        expect(views.map((r) => r.views)).toEqual([100, 0, 0, 0, 0]);

        yield* db
          .deleteFrom(s.comments)
          .where(
            inArray(
              s.comments.postId,
              db.select({ id: s.posts.id }).from(s.posts).where(eq(s.posts.title, "Effect")),
            ),
          );
        const left = yield* db.select({ body: s.comments.body }).from(s.comments);
        expect(left).toEqual([{ body: "Welcome" }]);
      }),
    );
  });

  describe("views over subqueries", () => {
    const s = makeSchema(h.columns);
    const top = View.make("top_posts", (q) => {
      const best = q
        .select({ authorId: s.posts.authorId, views: max(s.posts.views) })
        .from(s.posts)
        .groupBy(s.posts.authorId)
        .as("best");
      return q
        .select({ author: s.users.name, views: best.views })
        .from(s.users)
        .innerJoin(best, eq(best.authorId, s.users.id));
    });
    const discussed = View.make("discussed_posts", (q) =>
      q
        .select({ title: s.posts.title })
        .from(s.posts)
        .where(
          exists(
            q
              .select({ id: s.comments.id })
              .from(s.comments)
              .correlate(s.posts)
              .where(eq(s.comments.postId, s.posts.id)),
          ),
        ),
    );
    // Declared before the tables they read: the migrator orders them by what they read.
    const app = Database.make("app", { top, discussed, ...s.app.objects });

    registerTest(h, "a view's subqueries are read like its tables", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* seed(s, db as never);
        const best = yield* db.select().from(top).orderBy(desc(top.views));
        expect(best).toEqual([
          { author: "Ada", views: Option.some(100) },
          { author: "Cy", views: Option.some(50) },
          { author: "Bob", views: Option.some(0) },
        ]);
        const titles = yield* db.select().from(discussed).orderBy(discussed.title);
        expect(titles).toEqual([{ title: "Effect" }, { title: "Hello world" }]);
      }),
    );
  });
};
