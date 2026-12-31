/**
 * Set-returning functions (RETURNS TABLE / SETOF, RETURN QUERY) queried as
 * typed sources, and procedures run with CALL.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { asc, cast, Client, Database, eq, gt, Query, sql, Table } from "@thomasfosterau/effect-orm";
import {
  Aggregate,
  Cast,
  Column,
  Function,
  Operator,
  Plpgsql,
  Type,
} from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test, plain } from "../harness.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

const unbound = Query.unbound;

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
        unbound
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
          unbound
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
        unbound
          .update(posts)
          .set({ views: sql`${posts.views} + ${by}`.as(Schema.Finite) })
          .where(eq(posts.id, post)),
      ]),
  );

  const app = Database.make("pgroutines", { authors, posts, postsBy, popular, bump });

  // Both databases below declare these tables; a client over just them writes the rows.
  const seeded = Database.make("seed", { authors, posts });
  const seed = Effect.fn("seed")(function* () {
    const db = yield* Client.make(seeded);
    yield* db.insert(authors).values([
      { id: 1, name: "Ada" },
      { id: 2, name: "Grace" },
    ]);
    yield* db.insert(posts).values([
      { id: 1, authorId: 1, title: "Engines", views: 50 },
      { id: 2, authorId: 1, title: "Notes", views: 5 },
      { id: 3, authorId: 2, title: "Compilers", views: 20 },
    ]);
  });

  describe("postgres routines", () => {
    test(h, "a set-returning function as a typed source, and LATERAL", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.plan(app);
        expect(plan.statements.join("\n")).toContain(
          `RETURNS TABLE("id" integer, "title" text) LANGUAGE sql STABLE ROWS 20`,
        );
        expect(plan.statements.join("\n")).toContain(`RETURNS SETOF "posts" LANGUAGE plpgsql`);
        const db = yield* setup(h, app);
        yield* seed();
        const derived = postsBy("p", { author: 1 });
        const rows = yield* db
          .select({ id: derived.id, title: derived.title })
          .from(derived)
          .orderBy(asc(derived.id));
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
        expect(joined.map((result) => `${result.name}: ${result.title}`)).toEqual([
          "Ada: Engines",
          "Ada: Notes",
          "Grace: Compilers",
        ]);
        const hot = popular("hot");
        const hotRows = yield* db.select({ title: hot.title, views: hot.views }).from(hot);
        expect(
          Array.sort(
            hotRows.map((hotRow) => hotRow.title),
            Order.String,
          ),
        ).toEqual(["Compilers", "Engines"]);
      }),
    );

    test(h, "a procedure, run with CALL", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.plan(app);
        expect(plan.statements.join("\n")).toContain(
          `CREATE OR REPLACE PROCEDURE "bump_views"("post" integer, "by" integer DEFAULT 1) LANGUAGE plpgsql`,
        );
        yield* setup(h, app);
        yield* seed();
        yield* Function.call(bump, { post: 2, by: 10 });
        yield* Function.call(bump, { post: 2 });
        const [row] = yield* rawQuery<{ views: number }>(`SELECT views FROM posts WHERE id = 2`);
        expect(Number(row?.views)).toBe(16);
      }),
    );

    test(h, "aggregates, operators and casts", () =>
      Effect.gen(function* () {
        const addViews = Function.make(
          "add_views",
          {
            args: { state: Column.bigint(), v: Column.integer() },
            returns: Column.bigint(),
            volatility: "immutable",
          },
          ({ state, v: expr }) => Function.sql(sql`${state} + ${expr}`.as(Schema.BigInt)),
        );
        const totalViews = Aggregate.make("total_views", {
          args: { v: Column.integer() },
          state: Column.bigint(),
          step: addViews,
          initial: "0",
        });
        const nearFn = Function.make(
          "near",
          {
            args: { a: Column.integer(), b: Column.integer() },
            returns: Column.boolean(),
            volatility: "immutable",
          },
          ({ a: firstExpr, b: secondExpr }) =>
            Function.sql(sql`abs(${firstExpr} - ${secondExpr}) <= 5`.as(Schema.Boolean)),
        );
        const near = Operator.make("~~~", {
          left: Column.integer(),
          right: Column.integer(),
          returns: Column.boolean(),
          function: nearFn,
          commutator: "~~~",
        });
        const level = Type.enum("level", ["low", "high"]);
        const levelRank = Function.make(
          "level_rank",
          { args: { l: Column.enumOf(level) }, returns: Column.integer(), volatility: "immutable" },
          ({ l: expr }) =>
            Function.sql(sql`CASE ${expr} WHEN 'low' THEN 1 ELSE 2 END`.as(Schema.Finite)),
        );
        const rank = Cast.make(Column.enumOf(level), Column.integer(), { function: levelRank });
        const tagged = Table.make("tagged", {
          id: Column.integer().primaryKey(),
          level: Column.enumOf(level),
        });
        const extras = Database.make("pgroutines2", {
          authors,
          posts,
          addViews,
          totalViews,
          nearFn,
          near,
          level,
          levelRank,
          rank,
          tagged,
        });
        const plan = yield* h.migrator.plan(extras);
        expect(plan.statements).toContain(
          `CREATE AGGREGATE "total_views"(integer) (SFUNC = "add_views", STYPE = bigint, INITCOND = '0')`,
        );
        expect(plan.statements).toContain(
          `CREATE OPERATOR ~~~ (FUNCTION = "near", LEFTARG = integer, RIGHTARG = integer, COMMUTATOR = ~~~)`,
        );
        expect(plan.statements).toContain(
          `CREATE CAST ("level" AS integer) WITH FUNCTION "level_rank"("level")`,
        );
        const db = yield* setup(h, extras);
        yield* seed();
        const [sum] = yield* db.select({ n: totalViews({ v: posts.views }) }).from(posts);
        expect(plain(sum?.n)).toBe(75n);
        const close = yield* db
          .select({ id: posts.id })
          .from(posts)
          .where(near(posts.views, 18))
          .orderBy(asc(posts.id));
        expect(close).toEqual([{ id: 3 }]);
        yield* db.insert(tagged).values([
          { id: 1, level: "high" },
          { id: 2, level: "low" },
        ]);
        const ranks = yield* db
          .select({ r: cast(tagged.level, Column.integer()) })
          .from(tagged)
          .orderBy(asc(tagged.id));
        expect(ranks).toEqual([{ r: 2 }, { r: 1 }]);
      }),
    );
  });
};
