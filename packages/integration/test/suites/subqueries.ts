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
    seeded("exists over a correlated subquery", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(
            exists(
              db
                .select()
                .from(state.comments)
                .correlate(state.posts)
                .where(eq(state.comments.postId, state.posts.id)),
            ),
          )
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.title)).toEqual(["Effect", "Hello world"]);
      }),
    );

    seeded("notExists, with parameters inside and outside the subquery", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(
            notExists(
              db
                .select({ id: state.posts.id })
                .from(state.posts)
                .correlate(state.users)
                .where(eq(state.posts.authorId, state.users.id))
                .where(eq(state.posts.status, "published")),
            ),
          )
          .where(gt(state.users.id, 1))
          .orderBy(state.users.id);
        // Ada and Bob have published posts; Ada is filtered out by id anyway.
        expect(rows.map((row) => row.name)).toEqual(["Cy", "Dee"]);
      }),
    );

    seeded("inArray and notInArray over a one-field subquery", (db, state) =>
      Effect.gen(function* () {
        const commenters = db.select({ id: state.comments.authorId }).from(state.comments);
        const yes = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(inArray(state.users.id, commenters))
          .orderBy(state.users.id);
        expect(yes.map((result) => result.name)).toEqual(["Ada", "Bob", "Cy"]);
        const no = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(notInArray(state.users.id, commenters))
          .orderBy(state.users.id);
        expect(no.map((result) => result.name)).toEqual(["Dee"]);
      }),
    );

    seeded("a scalar subquery in a selection, NULL when it finds no row", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            title: state.posts.title,
            comments: scalar(
              db
                .select({ n: count() })
                .from(state.comments)
                .correlate(state.posts)
                .where(eq(state.comments.postId, state.posts.id)),
            ),
            first: scalar(
              db
                .select({ body: state.comments.body })
                .from(state.comments)
                .correlate(state.posts)
                .where(eq(state.comments.postId, state.posts.id))
                .orderBy(state.comments.id)
                .limit(1),
            ),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows).toEqual([
          { title: "Effect", comments: Option.some(2), first: Option.some("Nice") },
          { title: "Drizzle", comments: Option.some(0), first: Option.none() },
          { title: "Hello world", comments: Option.some(1), first: Option.some("Welcome") },
          { title: "Prisma", comments: Option.some(0), first: Option.none() },
          { title: "SQL", comments: Option.some(0), first: Option.none() },
        ]);
      }),
    );

    seeded("a scalar subquery compared in a filter", (db, state) =>
      Effect.gen(function* () {
        const busiest = scalar(db.select({ v: max(state.posts.views) }).from(state.posts));
        const rows = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(eq(state.posts.views, busiest));
        expect(rows).toEqual([{ title: "Effect" }]);
      }),
    );

    seeded("a grouped subquery joined under an alias", (db, state) =>
      Effect.gen(function* () {
        const top = db
          .select({ authorId: state.posts.authorId, views: max(state.posts.views) })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .as("top");
        const rows = yield* db
          .select({ name: state.users.name, views: top.views })
          .from(state.users)
          .innerJoin(top, eq(top.authorId, state.users.id))
          .orderBy(desc(top.views));
        expect(rows).toEqual([
          { name: "Ada", views: Option.some(100) },
          { name: "Cy", views: Option.some(50) },
          { name: "Bob", views: Option.some(0) },
        ]);
      }),
    );

    seeded("selecting from a subquery, with its parameters", (db, state) =>
      Effect.gen(function* () {
        const published = db
          .select({ id: state.posts.id, title: state.posts.title, views: state.posts.views })
          .from(state.posts)
          .where(eq(state.posts.status, "published"))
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
        const [node] = yield* db.select({ n: count() }).from(published);
        expect(node).toEqual({ n: 3 });
      }),
    );

    seeded("a subquery interpolated in sql``", (db, state) =>
      Effect.gen(function* () {
        const sub = db
          .select({ id: state.comments.id })
          .from(state.comments)
          .correlate(state.posts)
          .where(eq(state.comments.postId, state.posts.id));
        const rows = yield* db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(sql`EXISTS ${sub}`.mapWith(SqlBoolean))
          .orderBy(state.posts.id);
        expect(rows).toEqual([{ id: 1 }, { id: 3 }]);
      }),
    );

    seeded("correlated subqueries in UPDATE and DELETE", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .update(state.posts)
          .set({ views: 0 })
          .where(
            notExists(
              db
                .select()
                .from(state.comments)
                .correlate(state.posts)
                .where(eq(state.comments.postId, state.posts.id)),
            ),
          );
        const views = yield* db
          .select({ views: state.posts.views })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(views.map((view) => view.views)).toEqual([100, 0, 0, 0, 0]);

        yield* db
          .deleteFrom(state.comments)
          .where(
            inArray(
              state.comments.postId,
              db
                .select({ id: state.posts.id })
                .from(state.posts)
                .where(eq(state.posts.title, "Effect")),
            ),
          );
        const left = yield* db.select({ body: state.comments.body }).from(state.comments);
        expect(left).toEqual([{ body: "Welcome" }]);
      }),
    );
  });

  describe("views over subqueries", () => {
    const schema = makeSchema(h.columns);
    const top = View.make("top_posts", (queryBuilders) => {
      const best = queryBuilders
        .select({ authorId: schema.posts.authorId, views: max(schema.posts.views) })
        .from(schema.posts)
        .groupBy(schema.posts.authorId)
        .as("best");
      return queryBuilders
        .select({ author: schema.users.name, views: best.views })
        .from(schema.users)
        .innerJoin(best, eq(best.authorId, schema.users.id));
    });
    const discussed = View.make("discussed_posts", (queryBuilders) =>
      queryBuilders
        .select({ title: schema.posts.title })
        .from(schema.posts)
        .where(
          exists(
            queryBuilders
              .select({ id: schema.comments.id })
              .from(schema.comments)
              .correlate(schema.posts)
              .where(eq(schema.comments.postId, schema.posts.id)),
          ),
        ),
    );
    // Declared before the tables they read: the migrator orders them by what they read.
    const app = Database.make("app", { top, discussed, ...schema.app.objects });

    registerTest(h, "a view's subqueries are read like its tables", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* seed(schema, db);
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
