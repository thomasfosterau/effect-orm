/**
 * Conditional and null expressions: CASE, COALESCE, NULLIF, CAST,
 * IS [NOT] DISTINCT FROM, GREATEST / LEAST, NULLS FIRST / LAST, and the
 * DISTINCT aggregates.
 */
import * as Effect from "effect/Effect";
import { cast as unsafeCoerce } from "effect/Function";
import * as Option from "effect/Option";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import {
  and,
  asc,
  avgDistinct,
  caseOf,
  caseWhen,
  cast,
  coalesce,
  desc,
  eq,
  greatest,
  gt,
  gte,
  inArray,
  isDistinctFrom,
  isNotDistinctFrom,
  least,
  nullif,
  or,
  row,
  sumDistinct,
} from "@thomasfosterau/effect-orm";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const expressions = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("optional conditions", () => {
    seeded("and, or and where leave out undefined", (db, s) =>
      Effect.gen(function* () {
        const find = (filter: { readonly status?: "published"; readonly minViews?: number }) =>
          db
            .select({ id: s.posts.id })
            .from(s.posts)
            .where(
              and(
                filter.status === undefined ? undefined : eq(s.posts.status, filter.status),
                filter.minViews === undefined ? undefined : gte(s.posts.views, filter.minViews),
              ),
            )
            .where(undefined);
        expect(yield* find({})).toHaveLength(5);
        const published = yield* find({ status: "published" });
        const both = yield* find({ status: "published", minViews: 50 });
        expect(published.length).toBeGreaterThan(both.length);
        expect(both).toEqual([{ id: 1 }]);
        expect(
          yield* db
            .select()
            .from(s.posts)
            .where(or(undefined, eq(s.posts.id, 2))),
        ).toEqual([expect.objectContaining({ id: 2 })]);
        // Any of no conditions: none holds.
        expect(yield* db.select().from(s.posts).where(or(undefined))).toEqual([]);
      }),
    );

    seeded("a write whose conditions were all undefined is refused", (db, s) =>
      Effect.gen(function* () {
        const everything = and(undefined, and(undefined));
        const refusal = /every condition was undefined.*use \.all\(\)/;
        expect(() => db.deleteFrom(s.comments).where(everything)).toThrow(refusal);
        expect(() => db.update(s.posts).set({ views: 0 }).where(everything)).toThrow(refusal);
        // One condition left still narrows the write.
        yield* db.deleteFrom(s.comments).where(and(eq(s.comments.id, 1), undefined));
        expect(yield* db.count(s.comments)).toBe(2);
      }),
    );

    seeded("something that is not an expression names the clause it was given to", (db, s) =>
      Effect.sync(() => {
        // What an untyped caller, or another library's `sql` object, passes.
        class Foreign {
          readonly queryChunks = [this];
        }
        const foreign = unsafeCoerce<Foreign, never>(new Foreign());
        const query = db.select({ id: s.posts.id }).from(s.posts);
        expect(() => query.where(foreign)).toThrow(/^where takes effect-orm expressions.*Foreign/);
        expect(() => and(eq(s.posts.id, 1), foreign)).toThrow(/^and takes/);
        expect(() => query.innerJoin(s.users, foreign)).toThrow(/^on takes/);
        expect(() => query.orderBy(foreign)).toThrow(/^orderBy takes/);
        expect(() => query.having(foreign)).toThrow(/^having takes/);
        expect(() => db.deleteFrom(s.posts).where(foreign)).toThrow(/^deleteFrom\(\.\.\.\)\.where/);
        expect(() => db.select({ id: foreign }).from(s.posts).toSQL()).toThrow(
          /selection's fields/,
        );
      }),
    );
  });

  describe("expressions", () => {
    seeded("coalesce with a value and with a column", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            age: coalesce(s.users.age, 0),
            about: coalesce(s.users.bio, s.users.name),
            maybe: coalesce(s.users.bio, s.users.bio),
          })
          .from(s.users)
          .orderBy(s.users.id);
        expect(rows).toEqual([
          { age: 36, about: "Mathematician", maybe: Option.some("Mathematician") },
          { age: 25, about: "Bob", maybe: Option.none() },
          { age: 0, about: "hi", maybe: Option.some("hi") },
          { age: 41, about: "Dee", maybe: Option.none() },
        ]);
      }),
    );

    seeded("coalesce of a left-joined column", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title, reviewer: coalesce(s.users.name, "nobody") })
          .from(s.posts)
          .leftJoin(s.users, eq(s.posts.reviewerId, s.users.id))
          .orderBy(s.posts.id)
          .limit(2);
        expect(rows).toEqual([
          { title: "Effect", reviewer: "nobody" },
          { title: "Drizzle", reviewer: "Bob" },
        ]);
      }),
    );

    seeded("nullif", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: nullif(s.posts.views, 0) })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => Option.getOrNull(r.views))).toEqual([100, 10, null, 50, 30]);
      }),
    );

    seeded("is [not] distinct from treats NULL as a value", (db, s) =>
      Effect.gen(function* () {
        const noBio = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(isNotDistinctFrom(s.users.bio, Option.none()))
          .orderBy(s.users.id);
        expect(noBio.map((r) => r.name)).toEqual(["Bob", "Dee"]);
        const notHi = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(isDistinctFrom(s.users.bio, "hi"))
          .orderBy(s.users.id);
        expect(notHi.map((r) => r.name)).toEqual(["Ada", "Bob", "Dee"]);
        const flags = yield* db
          .select({
            same: isNotDistinctFrom(s.users.bio, s.users.bio),
            differs: isDistinctFrom(s.users.age, 25),
          })
          .from(s.users)
          .orderBy(s.users.id);
        expect(flags.map((r) => [r.same, r.differs])).toEqual([
          [true, true],
          [true, false],
          [true, true],
          [true, true],
        ]);
      }),
    );

    seeded("greatest and least ignore NULLs", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            hi: greatest(s.posts.rating, 4),
            lo: least(s.posts.rating, 4),
            both: greatest(s.posts.rating, s.posts.rating),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows).toEqual([
          { hi: 4.5, lo: 4, both: Option.some(4.5) },
          { hi: 4, lo: 4, both: Option.none() },
          { hi: 4, lo: 3, both: Option.some(3) },
          { hi: 4, lo: 4, both: Option.some(4) },
          { hi: 5, lo: 4, both: Option.some(5) },
        ]);
      }),
    );

    seeded("searched CASE with plain values", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            heat: caseWhen(gte(s.posts.views, 100), "hot")
              .when(gte(s.posts.views, 10), "warm")
              .else("cold"),
            score: caseWhen(gte(s.posts.views, 50), 1).else(0),
            big: caseWhen(gte(s.posts.views, 50), true).else(false),
            open: caseWhen(gte(s.posts.views, 50), "yes"),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => [r.heat, r.score, r.big, r.open])).toEqual([
          ["hot", 1, true, Option.some("yes")],
          ["warm", 0, false, Option.none()],
          ["cold", 0, false, Option.none()],
          ["warm", 1, true, Option.some("yes")],
          ["warm", 0, false, Option.none()],
        ]);
      }),
    );

    seeded("simple CASE with expression results", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            label: caseOf(s.posts.status)
              .when("published", s.posts.title)
              .when("draft", "(draft)")
              .else(Option.none()),
            rank: caseOf(s.posts.status).when("draft", 0).when("published", 1).else(2),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows).toEqual([
          { label: Option.some("Effect"), rank: 1 },
          { label: Option.some("(draft)"), rank: 0 },
          { label: Option.some("Hello world"), rank: 1 },
          { label: Option.some("(draft)"), rank: 0 },
          { label: Option.some("SQL"), rank: 1 },
        ]);
      }),
    );

    seeded("CASE in where and order by", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(eq(caseWhen(gte(s.posts.views, 30), "big").else("small"), "big"))
          .orderBy(asc(caseOf(s.posts.status).when("published", 0).else(1)), s.posts.id);
        expect(rows.map((r) => r.title)).toEqual(["Effect", "SQL", "Prisma"]);
      }),
    );

    seeded("cast to a column type of the dialect", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            views: cast(s.posts.views, h.columns.text()),
            age: cast(s.users.age, h.columns.text()),
          })
          .from(s.posts)
          .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
          .orderBy(s.posts.id)
          .limit(4);
        expect(rows).toEqual([
          { views: "100", age: Option.some("36") },
          { views: "10", age: Option.some("36") },
          { views: "0", age: Option.some("25") },
          { views: "50", age: Option.none() },
        ]);
      }),
    );

    seeded("order by with NULLS FIRST / LAST", (db, s) =>
      Effect.gen(function* () {
        const first = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .orderBy(asc(s.users.age, { nulls: "first" }));
        expect(first.map((r) => r.name)).toEqual(["Cy", "Bob", "Ada", "Dee"]);
        const last = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .orderBy(desc(s.users.age, { nulls: "last" }));
        expect(last.map((r) => r.name)).toEqual(["Dee", "Ada", "Bob", "Cy"]);
      }),
    );

    seeded("sumDistinct and avgDistinct", (db, s) =>
      Effect.gen(function* () {
        const result = yield* db
          .select({ sum: sumDistinct(s.posts.authorId), avg: avgDistinct(s.posts.authorId) })
          .from(s.posts)
          .one();
        expect(result.sum).toEqual(Option.some(6));
        expect(yield* Effect.fromOption(result.avg)).toBeCloseTo(2, 5);
      }),
    );

    seeded("row values: keyset comparisons and tuple IN lists", (db, s) =>
      Effect.gen(function* () {
        const key = row(s.posts.authorId, s.posts.views);
        expectTypeOf(key).toEqualTypeOf<
          import("@thomasfosterau/effect-orm/Expr").Expr<readonly [number, number], "posts">
        >();
        // Keyset pagination: the posts after (author 1, 30 views).
        const after = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(gt(key, [1, 30]))
          .orderBy(asc(s.posts.authorId), asc(s.posts.views));
        expect(after.map((r) => r.title)).toEqual(["Effect", "Hello world", "Prisma"]);
        const drafts = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(
            inArray(row(s.posts.authorId, s.posts.status), [
              [1, "draft"],
              [3, "draft"],
            ]),
          )
          .orderBy(asc(s.posts.title));
        expect(drafts.map((r) => r.title)).toEqual(["Drizzle", "Prisma"]);
        // A row compared with a row.
        const own = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .innerJoin(
            s.users,
            eq(row(s.users.id, s.users.name), row(s.posts.authorId, s.users.name)),
          )
          .where(eq(s.users.name, "Bob"));
        expect(own).toEqual([{ title: "Hello world" }]);
        expect(() =>
          db
            .select()
            .from(s.posts)
            // @ts-expect-error a row of 2 values compared with 1: eq checks at run time too.
            .where(eq(key, [1]))
            .toSQL(),
        ).toThrow("A row of 2 values");
      }),
    );
  });
};
