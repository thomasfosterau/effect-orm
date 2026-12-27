import * as Option from "effect/Option";
/**
 * Views and indexes declared in a database: created by the migrator,
 * selectable like tables, and enforced (unique and partial indexes).
 */
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { describe, expect, it } from "vite-plus/test";
import {
  Client,
  count,
  Database,
  desc,
  eq,
  gt,
  Index,
  isNull,
  named,
  sql as expression,
  sum,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { SqlNumber } from "@thomasfosterau/effect-orm/Expr";
import type { BugId } from "../bugs.ts";
import { type Env, failure, type Harness, rawQuery, test as registerTest } from "../harness.ts";
import { makeSchema, seed } from "../schema.ts";

export const views = (h: Harness) => {
  const s = makeSchema(h.columns);

  const published = View.make("published_posts", (q) =>
    q
      .select({ id: s.posts.id, title: s.posts.title, author: s.users.name, views: s.posts.views })
      .from(s.posts)
      .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
      .where(eq(s.posts.status, "published")),
  );
  const reviewer = Table.alias(s.users, "reviewer");
  const withReviewer = View.make("posts_with_reviewer", (q) =>
    q
      .select({ title: s.posts.title, reviewer: reviewer.name })
      .from(s.posts)
      .leftJoin(reviewer, eq(s.posts.reviewerId, reviewer.id)),
  );
  const renamed = View.make(
    "renamed_posts",
    (q) =>
      q
        .select({
          postTitle: s.posts.title,
          viewTotal: named(s.posts.views, "total"),
          reviewerName: reviewer.name,
        })
        .from(s.posts)
        .leftJoin(reviewer, eq(s.posts.reviewerId, reviewer.id)),
    { naming: "snake_case" },
  );
  const postsByAuthor = Index.make("posts_author_idx", s.posts, [s.posts.authorId, s.posts.views]);
  const emailUnique = Index.make("users_name_bio_idx", s.users, [s.users.name], {
    unique: true,
    where: isNull(s.users.bio),
  });

  const app = Database.make("app", {
    ...s.app.objects,
    published,
    withReviewer,
    renamed,
    postsByAuthor,
    emailUnique,
  });

  const test = <A, E>(
    name: string,
    f: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    registerTest(
      h,
      name,
      () =>
        Effect.gen(function* () {
          yield* h.migrator.apply(app);
          const db = yield* Client.make(app);
          yield* seed(s, db);
          return yield* f(db);
        }),
      bugs,
    );

  describe("views", () => {
    it("two columns of a view can't share a SQL name", () => {
      expect(() =>
        View.make("clash", (q) =>
          q.select({ id: s.posts.id, other: named(s.posts.views, "id") }).from(s.posts),
        ),
      ).toThrow('A view names both "id" and "other" "id"');
    });

    test("select from a view, with columns typed from its query", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: published.title, author: published.author })
          .from(published)
          .orderBy(published.id);
        expect(rows).toEqual([
          { title: "Effect", author: "Ada" },
          { title: "Hello world", author: "Bob" },
          { title: "SQL", author: "Ada" },
        ]);
      }));

    test("select() a whole view row", (db) =>
      Effect.gen(function* () {
        const rows = yield* db.select().from(published).where(gt(published.views, 50));
        expect(rows).toEqual([{ id: 1, title: "Effect", author: "Ada", views: 100 }]);
      }));

    test("filter, aggregate and order over a view", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: published.author, n: count(), views: sum(published.views) })
          .from(published)
          .groupBy(published.author)
          .orderBy(desc(count()));
        expect(rows).toEqual([
          { author: "Ada", n: 2, views: Option.some(130) },
          { author: "Bob", n: 1, views: Option.some(0) },
        ]);
      }));

    test("a view over a left join has nullable columns", (db) =>
      Effect.gen(function* () {
        const rows = yield* db.select().from(withReviewer).orderBy(withReviewer.title);
        expect(rows).toEqual([
          { title: "Drizzle", reviewer: Option.some("Bob") },
          { title: "Effect", reviewer: Option.none() },
          { title: "Hello world", reviewer: Option.none() },
          { title: "Prisma", reviewer: Option.none() },
          { title: "SQL", reviewer: Option.none() },
        ]);
      }));

    test("a view's columns take their SQL names from its naming, or their own", (db) =>
      Effect.gen(function* () {
        const raw = yield* rawQuery<{ total: number | bigint }>(
          `SELECT post_title, total, reviewer_name FROM renamed_posts WHERE total = 100`,
        );
        expect(raw.map((r) => ({ ...r, total: Number(r.total) }))).toEqual([
          { post_title: "Effect", total: 100, reviewer_name: null },
        ]);

        // Queries still use the keys.
        const rows = yield* db
          .select()
          .from(renamed)
          .where(gt(renamed.viewTotal, 50))
          .orderBy(renamed.postTitle);
        expect(rows).toEqual([
          { postTitle: "Effect", viewTotal: 100, reviewerName: Option.none() },
        ]);
      }));

    test("View.inline reads a view's query as a subquery or a CTE", (db) =>
      Effect.gen(function* () {
        const r = View.inline(renamed, "r");
        const query = db
          .select({ title: r.postTitle, reviewer: r.reviewerName, email: s.users.email })
          .from(r)
          .innerJoin(s.users, eq(r.reviewerName, s.users.name));
        expect(query.toSQL().sql).not.toContain("renamed_posts");
        const drizzle = [
          { title: "Drizzle", reviewer: Option.some("Bob"), email: "bob@example.com" },
        ];
        expect(yield* query).toEqual(drizzle);

        const p = View.inline(published, "p", { materialized: true });
        const cte = db.with(p).select({ title: p.title }).from(p).where(eq(p.author, "Bob"));
        expect(cte.toSQL().sql).toMatch(/^WITH "p" AS MATERIALIZED/);
        expect(yield* cte).toEqual([{ title: "Hello world" }]);

        // It needs the view's tables, not the view.
        const tables = yield* Client.make(s.app);
        expect(yield* tables.select({ n: count() }).from(p)).toEqual([{ n: 3 }]);
      }));

    test("a view can be joined with a table", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: published.title, email: s.users.email })
          .from(published)
          .innerJoin(s.users, eq(published.author, s.users.name))
          .orderBy(published.id);
        expect(rows.map((r) => r.email)).toEqual([
          "ada@example.com",
          "bob@example.com",
          "ada@example.com",
        ]);
      }));

    registerTest(h, "a view is created after the tables its sql names, and reads them", () =>
      Effect.gen(function* () {
        const authors = Table.make("authors", { id: h.columns.integer().primaryKey() });
        const books = Table.make("books", { id: h.columns.integer().primaryKey() });
        const totals = View.make("totals", (q) =>
          q
            .select({
              id: authors.id,
              books: expression`(SELECT count(*) FROM ${books})`.as(SqlNumber),
            })
            .from(authors),
        );
        // The view is declared first; only its fragment names `books`.
        const library = Database.make("library", { totals, authors, books });
        yield* h.migrator.apply(library);
        const db = yield* Client.make(library);
        const results = yield* db.select().from(totals).reactiveMailbox();
        expect(yield* Queue.take(results)).toEqual([]);
        yield* db.insert(authors).values({ id: 1 });
        expect(yield* Queue.take(results)).toEqual([{ id: 1, books: 0 }]);
        yield* db.insert(books).values({ id: 1 });
        expect(yield* Queue.take(results)).toEqual([{ id: 1, books: 1 }]);
      }),
    );

    test("a view sees writes to its tables", (db) =>
      Effect.gen(function* () {
        yield* db.update(s.posts).set({ status: "published" }).where(eq(s.posts.title, "Prisma"));
        const rows = yield* db.select({ title: published.title }).from(published);
        expect(rows).toHaveLength(4);
      }));
  });

  describe("indexes", () => {
    test("a partial unique index is enforced only where its predicate holds", (db) =>
      Effect.gen(function* () {
        // Cy has a bio, so another "Cy" without one is fine...
        yield* db.insert(s.users).values({ name: "Cy", email: "cy2@x" });
        // ...but a second "Cy" without a bio is not.
        const err = yield* failure(db.insert(s.users).values({ name: "Cy", email: "cy3@x" }));
        expect(err._tag).toBe("UniqueViolation");
        // Rows outside the predicate never conflict.
        yield* db.insert(s.users).values({ name: "Cy", email: "cy4@x", bio: "b" });
      }));

    test("indexes exist in the database catalog", () =>
      Effect.gen(function* () {
        const sql =
          h.dialect.name === "sqlite"
            ? `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('posts_author_idx', 'users_name_bio_idx') ORDER BY name`
            : `SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('posts_author_idx', 'users_name_bio_idx') AND schemaname = current_schema() ORDER BY indexname`;
        const rows = yield* rawQuery<{ name: string }>(sql);
        expect(rows.map((r) => r.name)).toEqual(["posts_author_idx", "users_name_bio_idx"]);
      }));
  });
};
