/**
 * Set-returning functions (RETURNS TABLE / SETOF, RETURN QUERY) queried as
 * typed sources, and procedures run with CALL.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { asc, Database, eq, gt, Query, sql, Table } from "@thomasfosterau/effect-orm";
import { Column, Function, Plpgsql } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";

const q = Query.unbound;

export const postgresRoutines = (h: Harness) => {
  const authors = Table.make("authors", {
    id: Column.integer().primaryKey(),
    name: Column.text(),
  });
  const posts = Table.make("posts", {
    id: Column.integer().primaryKey(),
    authorId: Column.integer().named("author_id"),
    title: Column.text(),
    views: Column.integer().default(0),
  });

  // RETURNS TABLE, with a SQL body.
  const postsBy = Function.table(
    "posts_by",
    {
      args: { author: Column.integer() },
      returns: { id: Column.integer(), title: Column.text() },
      volatility: "stable",
      rows: 20,
    },
    ({ author }) =>
      Function.sql(
        q
          .select({ id: posts.id, title: posts.title })
          .from(posts)
          .where(eq(posts.authorId, author)),
      ),
  );

  // RETURNS SETOF a table, with RETURN QUERY.
  const popular = Function.table(
    "popular_posts",
    { args: { min: Column.integer().default(10) }, returns: posts, volatility: "stable" },
    ({ min }) =>
      Plpgsql.block([
        Plpgsql.returnQuery(
          q
            .select({
              id: posts.id,
              authorId: posts.authorId,
              title: posts.title,
              views: posts.views,
            })
            .from(posts)
            .where(gt(posts.views, min)),
        ),
      ]),
  );

  // A procedure: writes, then CALL.
  const bump = Function.procedure(
    "bump_views",
    { args: { post: Column.integer(), by: Column.integer().default(1) } },
    ({ post, by }) =>
      Plpgsql.block([
        q
          .update(posts)
          .set({ views: sql`${posts.views} + ${by}`.as(Schema.Number) })
          .where(eq(posts.id, post)),
      ]),
  );

  const app = Database.make("pgroutines", { authors, posts, postsBy, popular, bump });

  const seed = (db: any) =>
    Effect.gen(function* () {
      yield* db.insert(authors).values([
        { id: 1, name: "Ada" },
        { id: 2, name: "Grace" },
      ]);
      yield* db.insert(posts).values([
        { id: 1, authorId: 1, title: "Engines", views: 50 },
        { id: 2, authorId: 1, title: "Notes", views: 5 },
        { id: 3, authorId: 2, title: "Compilers", views: 20 },
      ]);
    }) as Effect.Effect<void, unknown>;

  describe("postgres routines", () => {
    test(h, "a set-returning function as a typed source, and LATERAL", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.plan(app);
        expect(plan.statements.join("\n")).toContain(
          `RETURNS TABLE("id" integer, "title" text) LANGUAGE sql STABLE ROWS 20`,
        );
        expect(plan.statements.join("\n")).toContain(`RETURNS SETOF "posts" LANGUAGE plpgsql`);
        const db = yield* setup(h, app);
        yield* seed(db);
        const p = postsBy("p", { author: 1 });
        const rows = yield* db.select({ id: p.id, title: p.title }).from(p).orderBy(asc(p.id));
        expect(rows).toEqual([
          { id: 1, title: "Engines" },
          { id: 2, title: "Notes" },
        ]);
        // An argument from another table: a lateral join.
        const theirs = postsBy("theirs", { author: authors.id });
        const joined = yield* db
          .select({ name: authors.name, title: theirs.title })
          .from(authors)
          .crossJoinLateral(theirs)
          .orderBy(asc(theirs.id));
        expect(joined.map((r) => `${r.name}: ${r.title}`)).toEqual([
          "Ada: Engines",
          "Ada: Notes",
          "Grace: Compilers",
        ]);
        const hot = popular("hot");
        const hotRows = yield* db.select({ title: hot.title, views: hot.views }).from(hot);
        expect(hotRows.map((r) => r.title).sort()).toEqual(["Compilers", "Engines"]);
      }),
    );

    test(h, "a procedure, run with CALL", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.plan(app);
        expect(plan.statements.join("\n")).toContain(
          `CREATE OR REPLACE PROCEDURE "bump_views"("post" integer, "by" integer DEFAULT 1) LANGUAGE plpgsql`,
        );
        const db = yield* setup(h, app);
        yield* seed(db);
        yield* Function.call(bump, { post: 2, by: 10 });
        yield* Function.call(bump, { post: 2 });
        const [row] = yield* rawQuery<{ views: number }>(`SELECT views FROM posts WHERE id = 2`);
        expect(Number(row?.views)).toBe(16);
      }),
    );
  });
};
