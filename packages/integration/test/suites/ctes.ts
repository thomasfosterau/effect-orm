/**
 * Common table expressions: `db.with(query.as(name))` and `Query.recursive`.
 */
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, count, eq, gt, inArray, lt, Query, sql, upper } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { SqlInt } from "@thomasfosterau/effect-orm/Expr";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const ctes = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("common table expressions", () => {
    seeded("a CTE is named in WITH and read by name", (db, s) =>
      Effect.gen(function* () {
        const popular = db
          .select({ id: s.posts.id, title: s.posts.title, authorId: s.posts.authorId })
          .from(s.posts)
          .where(gt(s.posts.views, 20))
          .as("popular");
        const q = db
          .with(popular)
          .select({ title: popular.title, author: s.users.name })
          .from(popular)
          .innerJoin(s.users, eq(s.users.id, popular.authorId))
          .orderBy(asc(popular.title));
        const { sql: text } = q.toSQL();
        expect(text.startsWith(`WITH "popular" AS (SELECT `)).toBe(true);
        expect(text).toContain(` FROM "popular" INNER JOIN "users"`);
        const rows = yield* q;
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

    seeded("a later CTE reads an earlier one; a CTE is read twice", (db, s) =>
      Effect.gen(function* () {
        const published = db
          .select({ id: s.posts.id, authorId: s.posts.authorId })
          .from(s.posts)
          .where(eq(s.posts.status, "published"))
          .as("published");
        const prolific = db
          .select({ authorId: published.authorId, n: count() })
          .from(published)
          .groupBy(published.authorId)
          .as("prolific");
        const rows = yield* db
          .with(published, prolific)
          .select({ name: s.users.name, n: prolific.n })
          .from(prolific)
          .innerJoin(s.users, eq(s.users.id, prolific.authorId))
          .where(inArray(s.users.id, db.select({ id: published.authorId }).from(published)))
          .orderBy(asc(s.users.name));
        expect(rows).toEqual([
          { name: "Ada", n: 2 },
          { name: "Bob", n: 1 },
        ]);
      }),
    );

    seeded("a recursive CTE counts until its step returns no rows", (db, s) =>
      Effect.gen(function* () {
        const numbers = Query.recursive(
          "numbers",
          db
            .select({ n: sql`1`.as(SqlInt) })
            .from(s.users)
            .where(eq(s.users.name, "Ada")),
          (self) =>
            db
              .select({ n: sql`${self.n} + 1`.as(SqlInt) })
              .from(self)
              .where(lt(self.n, 5)),
        );
        const q = db.select({ n: numbers.n }).from(numbers).orderBy(asc(numbers.n));
        expect(q.toSQL().sql.startsWith(`WITH RECURSIVE "numbers" AS (SELECT `)).toBe(true);
        const rows = yield* q;
        expectTypeOf(rows).toEqualTypeOf<ReadonlyArray<{ readonly n: number }>>();
        expect(rows.map((r) => r.n)).toEqual([1, 2, 3, 4, 5]);
        // @ts-expect-error a table is not a CTE: db.with takes query.as(name)
        db.with(s.users);
        const correlated = db
          .select({ id: s.comments.id })
          .from(s.comments)
          .correlate(s.posts)
          .where(eq(s.comments.postId, s.posts.id))
          .as("correlated");
        // @ts-expect-error a correlated subquery can't be a CTE
        db.with(correlated);
        // Declared explicitly, it is rendered once.
        const again = db.with(numbers).select({ total: count() }).from(numbers);
        expect(again.toSQL().sql.match(/WITH/g)).toHaveLength(1);
        expect(yield* again).toEqual([{ total: 5 }]);
      }),
    );

    seeded("a recursive CTE with distinct: true stops on cycles", (db, s) =>
      Effect.gen(function* () {
        const cycle = Query.recursive(
          "cycle",
          db
            .select({ n: sql`1`.as(SqlInt) })
            .from(s.users)
            .where(eq(s.users.name, "Ada")),
          (self) => db.select({ n: sql`${self.n} % 3 + 1`.as(SqlInt) }).from(self),
          { distinct: true },
        );
        const rows = yield* db.select({ n: cycle.n }).from(cycle).orderBy(asc(cycle.n));
        expect(rows.map((r) => r.n)).toEqual([1, 2, 3]);
      }),
    );

    seeded("a recursive CTE walks a relation", (db, s) =>
      Effect.gen(function* () {
        // Bob, then the authors of the posts each one found reviewed.
        const reach = Query.recursive(
          "reach",
          db.select({ userId: s.users.id }).from(s.users).where(eq(s.users.name, "Bob")),
          (self) =>
            db
              .select({ userId: s.posts.authorId })
              .from(s.posts)
              .innerJoin(self, eq(s.posts.reviewerId, self.userId)),
          { distinct: true },
        );
        const rows = yield* db
          .select({ name: s.users.name })
          .from(reach)
          .innerJoin(s.users, eq(s.users.id, reach.userId))
          .orderBy(asc(s.users.name));
        expect(rows).toEqual([{ name: "Ada" }, { name: "Bob" }]);
      }),
    );

    seeded("a CTE can be AS MATERIALIZED or AS NOT MATERIALIZED", (db, s) =>
      Effect.gen(function* () {
        const once = db
          .select({ id: s.posts.id })
          .from(s.posts)
          .where(gt(s.posts.views, 20))
          .as("once", { materialized: true });
        const inlined = db
          .select({ id: s.posts.id })
          .from(s.posts)
          .where(eq(s.posts.status, "published"))
          .as("inlined", { materialized: false });
        const q = db
          .with(once, inlined)
          .select({ n: count() })
          .from(once)
          .innerJoin(inlined, eq(inlined.id, once.id));
        const { sql: text } = q.toSQL();
        expect(text).toContain(`"once" AS MATERIALIZED (SELECT `);
        expect(text).toContain(`"inlined" AS NOT MATERIALIZED (SELECT `);
        // Effect and SQL: over 20 views and published.
        expect(yield* q).toEqual([{ n: 2 }]);
      }),
    );

    if (h.dialect.name === "postgres") {
      seeded("a data-modifying CTE moves rows in one statement (Postgres)", (db, s) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(s.posts);
          const samples = Pg.Table.of(s.samples);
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
          expect(left.map((r) => r.title)).toEqual(["Effect", "Hello world", "SQL"]);
          const archived = yield* db
            .select({ text: samples.text, int: samples.int })
            .from(samples)
            .orderBy(asc(samples.text));
          expect(archived).toEqual([
            { text: "Drizzle", int: 10 },
            { text: "Prisma", int: 50 },
          ]);
        }),
      );

      seeded("a select reads the rows a data-modifying CTE returns (Postgres)", (db, s) =>
        Effect.gen(function* () {
          const users = Pg.Table.of(s.users);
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
          expect(after.map((r) => r.name)).toEqual(["ADA", "BOB", "Cy", "Dee"]);
        }),
      );
    }
  });
};
