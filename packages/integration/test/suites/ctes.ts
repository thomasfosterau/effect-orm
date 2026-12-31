/**
 * Common table expressions: `db.with(query.as(name))` and `Query.recursive`.
 */
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, count, eq, gt, inArray, lt, Query, sql, upper } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { SqlInt } from "@thomasfosterau/effect-orm/Expr";
import { type Harness, plain } from "../harness.ts";
import { fixture } from "../schema.ts";

export const ctes = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("common table expressions", () => {
    seeded("a CTE is named in WITH and read by name", (db, state) =>
      Effect.gen(function* () {
        const popular = db
          .select({ id: state.posts.id, title: state.posts.title, authorId: state.posts.authorId })
          .from(state.posts)
          .where(gt(state.posts.views, 20))
          .as("popular");
        const selectQuery = db
          .with(popular)
          .select({ title: popular.title, author: state.users.name })
          .from(popular)
          .innerJoin(state.users, eq(state.users.id, popular.authorId))
          .orderBy(asc(popular.title));
        const { sql: text } = selectQuery.toSQL();
        expect(text.startsWith(`WITH "popular" AS (SELECT `)).toBe(true);
        expect(text).toContain(` FROM "popular" INNER JOIN "users"`);
        const rows = yield* selectQuery;
        expectTypeOf(rows).toEqualTypeOf<
          ReadonlyArray<{ readonly title: string; readonly author: string }>
        >();
        expect(rows).toEqual([
          { title: "Effect", author: "Ada" },
          { title: "Prisma", author: "Cy" },
          { title: "SQL", author: "Ada" },
        ]);
      }),
    );

    seeded("a later CTE reads an earlier one; a CTE is read twice", (db, state) =>
      Effect.gen(function* () {
        const published = db
          .select({ id: state.posts.id, authorId: state.posts.authorId })
          .from(state.posts)
          .where(eq(state.posts.status, "published"))
          .as("published");
        const prolific = db
          .select({ authorId: published.authorId, n: count() })
          .from(published)
          .groupBy(published.authorId)
          .as("prolific");
        const rows = yield* db
          .with(published, prolific)
          .select({ name: state.users.name, n: prolific.n })
          .from(prolific)
          .innerJoin(state.users, eq(state.users.id, prolific.authorId))
          .where(inArray(state.users.id, db.select({ id: published.authorId }).from(published)))
          .orderBy(asc(state.users.name));
        expect(rows).toEqual([
          { name: "Ada", n: 2 },
          { name: "Bob", n: 1 },
        ]);
      }),
    );

    seeded("a recursive CTE counts until its step returns no rows", (db, state) =>
      Effect.gen(function* () {
        const numbers = Query.recursive(
          "numbers",
          db
            .select({ n: sql`1`.as(SqlInt) })
            .from(state.users)
            .where(eq(state.users.name, "Ada")),
          (self) =>
            db
              .select({ n: sql`${self.n} + 1`.as(SqlInt) })
              .from(self)
              .where(lt(self.n, 5)),
        );
        const selectQuery = db.select({ n: numbers.n }).from(numbers).orderBy(asc(numbers.n));
        expect(selectQuery.toSQL().sql.startsWith(`WITH RECURSIVE "numbers" AS (SELECT `)).toBe(
          true,
        );
        const rows = yield* selectQuery;
        expectTypeOf(rows).toEqualTypeOf<ReadonlyArray<{ readonly n: number }>>();
        expect(rows.map((row) => row.n)).toEqual([1, 2, 3, 4, 5]);
        // @ts-expect-error a table is not a CTE: db.with takes query.as(name)
        db.with(state.users);
        const correlated = db
          .select({ id: state.comments.id })
          .from(state.comments)
          .correlate(state.posts)
          .where(eq(state.comments.postId, state.posts.id))
          .as("correlated");
        // @ts-expect-error a correlated subquery can't be a CTE
        db.with(correlated);
        // Declared explicitly, it is rendered once.
        const again = db.with(numbers).select({ total: count() }).from(numbers);
        expect(again.toSQL().sql.match(/WITH/g)).toHaveLength(1);
        expect(yield* again).toEqual([{ total: 5 }]);
      }),
    );

    seeded("a recursive CTE with distinct: true stops on cycles", (db, state) =>
      Effect.gen(function* () {
        const cycle = Query.recursive(
          "cycle",
          db
            .select({ n: sql`1`.as(SqlInt) })
            .from(state.users)
            .where(eq(state.users.name, "Ada")),
          (self) => db.select({ n: sql`${self.n} % 3 + 1`.as(SqlInt) }).from(self),
          { distinct: true },
        );
        const rows = yield* db.select({ n: cycle.n }).from(cycle).orderBy(asc(cycle.n));
        expect(rows.map((row) => row.n)).toEqual([1, 2, 3]);
      }),
    );

    seeded("a recursive CTE walks a relation", (db, state) =>
      Effect.gen(function* () {
        // Bob, then the authors of the posts each one found reviewed.
        const reach = Query.recursive(
          "reach",
          db
            .select({ userId: state.users.id })
            .from(state.users)
            .where(eq(state.users.name, "Bob")),
          (self) =>
            db
              .select({ userId: state.posts.authorId })
              .from(state.posts)
              .innerJoin(self, eq(state.posts.reviewerId, self.userId)),
          { distinct: true },
        );
        const rows = yield* db
          .select({ name: state.users.name })
          .from(reach)
          .innerJoin(state.users, eq(state.users.id, reach.userId))
          .orderBy(asc(state.users.name));
        expect(rows).toEqual([{ name: "Ada" }, { name: "Bob" }]);
      }),
    );

    seeded("a CTE can be AS MATERIALIZED or AS NOT MATERIALIZED", (db, state) =>
      Effect.gen(function* () {
        const once = db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(gt(state.posts.views, 20))
          .as("once", { materialized: true });
        const inlined = db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(eq(state.posts.status, "published"))
          .as("inlined", { materialized: false });
        const selectQuery = db
          .with(once, inlined)
          .select({ n: count() })
          .from(once)
          .innerJoin(inlined, eq(inlined.id, once.id));
        const { sql: text } = selectQuery.toSQL();
        expect(text).toContain(`"once" AS MATERIALIZED (SELECT `);
        expect(text).toContain(`"inlined" AS NOT MATERIALIZED (SELECT `);
        // Effect and SQL: over 20 views and published.
        expect(yield* selectQuery).toEqual([{ n: 2 }]);
      }),
    );

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      seeded("a recursive CTE with SEARCH and CYCLE (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const users = Pg.Table.of(state.users);
          const posts = Pg.Table.of(state.posts);
          // 1 -> 2 -> 3 -> 1: CYCLE stops at the repeat and marks it.
          const cycle = Query.recursive(
            "cycle",
            db
              .select({ n: sql`1`.as(SqlInt) })
              .from(users)
              .where(eq(users.name, "Ada")),
            (self) => db.select({ n: sql`${self.n} % 3 + 1`.as(SqlInt) }).from(self),
            {
              search: { first: "breadth", by: ["n"], set: "ord" },
              cycle: { by: ["n"], set: "isCycle", using: "path" },
            },
          );
          const selectQuery = db
            .select({ n: cycle.n, isCycle: cycle.isCycle })
            .from(cycle)
            .orderBy(asc(cycle.ord));
          expect(selectQuery.toSQL().sql).toContain(
            `) SEARCH BREADTH FIRST BY "n" SET "ord" CYCLE "n" SET "isCycle" USING "path"`,
          );
          const rows = yield* selectQuery;
          expectTypeOf(rows).toEqualTypeOf<
            ReadonlyArray<{ readonly n: number; readonly isCycle: boolean }>
          >();
          expect(rows).toEqual([
            { n: 1, isCycle: false },
            { n: 2, isCycle: false },
            { n: 3, isCycle: false },
            { n: 1, isCycle: true },
          ]);
          // Depth first over the posts each author's posts were reviewed by.
          const tree = Query.recursive(
            "tree",
            db
              .select({ id: users.id, depth: sql`0`.as(SqlInt) })
              .from(users)
              .where(eq(users.name, "Bob")),
            (self) =>
              db
                .select({ id: posts.authorId, depth: sql`${self.depth} + 1`.as(SqlInt) })
                .from(posts)
                .innerJoin(self, eq(posts.reviewerId, self.id)),
            { search: { first: "depth", by: ["id"], set: "seq" } },
          );
          const walk = yield* db
            .select({ id: tree.id, depth: tree.depth })
            .from(tree)
            .orderBy(asc(tree.seq));
          expect(walk).toEqual([
            { id: 2, depth: 0 },
            { id: 1, depth: 1 },
          ]);
          expect(() =>
            Query.recursive(
              "bad",
              db.select({ n: users.id }).from(users),
              // @ts-expect-error the cycle column is not one of its fields: Query.recursive checks at run time too.
              (self) => db.select({ n: self.n }).from(self),
              { cycle: { by: ["m"], set: "c", using: "p" } },
            ),
          ).toThrow("m is not one of its fields");
        }),
      );

      seeded("a data-modifying CTE moves rows in one statement (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const samples = Pg.Table.of(state.samples);
          const moved = db
            .deleteFrom(posts)
            .where(eq(posts.status, "draft"))
            .returning({ text: posts.title, int: posts.views })
            .as("moved");
          const insert = db.insert(samples).select(db.select().from(moved));
          const { sql: text } = insert.toSQL();
          expect(text.startsWith(`WITH "moved" AS (DELETE FROM "posts"`)).toBe(true);
          expect(text).toContain(`RETURNING`);
          expect(text).toContain(`) INSERT INTO "samples"`);
          yield* insert;
          const left = yield* db
            .select({ title: posts.title })
            .from(posts)
            .orderBy(asc(posts.title));
          expect(left.map((result) => result.title)).toEqual(["Effect", "Hello world", "SQL"]);
          const archived = yield* db
            .select({ text: samples.text, int: samples.int })
            .from(samples)
            .orderBy(asc(samples.text));
          expect(plain(archived)).toEqual([
            { text: "Drizzle", int: 10 },
            { text: "Prisma", int: 50 },
          ]);
        }),
      );

      seeded("a select reads the rows a data-modifying CTE returns (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const users = Pg.Table.of(state.users);
          const renamed = db
            .update(users)
            .set({ name: upper(users.name) })
            .where(lt(users.id, 3))
            .returning({ id: users.id, name: users.name })
            .as("renamed");
          const rows = yield* db
            .select({ name: renamed.name })
            .from(renamed)
            .orderBy(asc(renamed.name));
          expectTypeOf(rows).toEqualTypeOf<ReadonlyArray<{ readonly name: string }>>();
          expect(rows).toEqual([{ name: "ADA" }, { name: "BOB" }]);
          const after = yield* db.select({ name: users.name }).from(users).orderBy(asc(users.id));
          expect(after.map((result) => result.name)).toEqual(["ADA", "BOB", "Cy", "Dee"]);
        }),
      );
    });
  });
};
