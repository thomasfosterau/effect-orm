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
    seeded("and, or and where leave out undefined", (db, state) =>
      Effect.gen(function* () {
        const find = (filter: { readonly status?: "published"; readonly minViews?: number }) =>
          db
            .select({ id: state.posts.id })
            .from(state.posts)
            .where(
              and(
                filter.status === undefined ? undefined : eq(state.posts.status, filter.status),
                filter.minViews === undefined ? undefined : gte(state.posts.views, filter.minViews),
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
            .from(state.posts)
            .where(or(undefined, eq(state.posts.id, 2))),
        ).toEqual([expect.objectContaining({ id: 2 })]);
        // Any of no conditions: none holds.
        expect(yield* db.select().from(state.posts).where(or(undefined))).toEqual([]);
      }),
    );

    seeded("a write whose conditions were all undefined is refused", (db, state) =>
      Effect.gen(function* () {
        const everything = and(undefined, and(undefined));
        const refusal = /every condition was undefined.*use \.all\(\)/;
        expect(() => db.deleteFrom(state.comments).where(everything)).toThrow(refusal);
        expect(() => db.update(state.posts).set({ views: 0 }).where(everything)).toThrow(refusal);
        // One condition left still narrows the write.
        yield* db.deleteFrom(state.comments).where(and(eq(state.comments.id, 1), undefined));
        expect(yield* db.count(state.comments)).toBe(2);
      }),
    );

    seeded("something that is not an expression names the clause it was given to", (db, state) =>
      Effect.sync(() => {
        // What an untyped caller, or another library's `sql` object, passes.
        class Foreign {
          readonly queryChunks = [this];
        }
        const foreign = unsafeCoerce<Foreign, never>(new Foreign());
        const query = db.select({ id: state.posts.id }).from(state.posts);
        expect(() => query.where(foreign)).toThrow(/^where takes effect-orm expressions.*Foreign/);
        expect(() => and(eq(state.posts.id, 1), foreign)).toThrow(/^and takes/);
        expect(() => query.innerJoin(state.users, foreign)).toThrow(/^on takes/);
        expect(() => query.orderBy(foreign)).toThrow(/^orderBy takes/);
        expect(() => query.having(foreign)).toThrow(/^having takes/);
        expect(() => db.deleteFrom(state.posts).where(foreign)).toThrow(
          /^deleteFrom\(\.\.\.\)\.where/,
        );
        expect(() => db.select({ id: foreign }).from(state.posts).toSQL()).toThrow(
          /selection's fields/,
        );
      }),
    );
  });

  describe("expressions", () => {
    seeded("coalesce with a value and with a column", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            age: coalesce(state.users.age, 0),
            about: coalesce(state.users.bio, state.users.name),
            maybe: coalesce(state.users.bio, state.users.bio),
          })
          .from(state.users)
          .orderBy(state.users.id);
        expect(rows).toEqual([
          { age: 36, about: "Mathematician", maybe: Option.some("Mathematician") },
          { age: 25, about: "Bob", maybe: Option.none() },
          { age: 0, about: "hi", maybe: Option.some("hi") },
          { age: 41, about: "Dee", maybe: Option.none() },
        ]);
      }),
    );

    seeded("coalesce of a left-joined column", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title, reviewer: coalesce(state.users.name, "nobody") })
          .from(state.posts)
          .leftJoin(state.users, eq(state.posts.reviewerId, state.users.id))
          .orderBy(state.posts.id)
          .limit(2);
        expect(rows).toEqual([
          { title: "Effect", reviewer: "nobody" },
          { title: "Drizzle", reviewer: "Bob" },
        ]);
      }),
    );

    seeded("nullif", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: nullif(state.posts.views, 0) })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((result) => Option.getOrNull(result.views))).toEqual([
          100,
          10,
          null,
          50,
          30,
        ]);
      }),
    );

    seeded("is [not] distinct from treats NULL as a value", (db, state) =>
      Effect.gen(function* () {
        const noBio = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(isNotDistinctFrom(state.users.bio, Option.none()))
          .orderBy(state.users.id);
        expect(noBio.map((result) => result.name)).toEqual(["Bob", "Dee"]);
        const notHi = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(isDistinctFrom(state.users.bio, "hi"))
          .orderBy(state.users.id);
        expect(notHi.map((result) => result.name)).toEqual(["Ada", "Bob", "Dee"]);
        const flags = yield* db
          .select({
            same: isNotDistinctFrom(state.users.bio, state.users.bio),
            differs: isDistinctFrom(state.users.age, 25),
          })
          .from(state.users)
          .orderBy(state.users.id);
        expect(flags.map((flag) => [flag.same, flag.differs])).toEqual([
          [true, true],
          [true, false],
          [true, true],
          [true, true],
        ]);
      }),
    );

    seeded("greatest and least ignore NULLs", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            hi: greatest(state.posts.rating, 4),
            lo: least(state.posts.rating, 4),
            both: greatest(state.posts.rating, state.posts.rating),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows).toEqual([
          { hi: 4.5, lo: 4, both: Option.some(4.5) },
          { hi: 4, lo: 4, both: Option.none() },
          { hi: 4, lo: 3, both: Option.some(3) },
          { hi: 4, lo: 4, both: Option.some(4) },
          { hi: 5, lo: 4, both: Option.some(5) },
        ]);
      }),
    );

    seeded("searched CASE with plain values", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            heat: caseWhen(gte(state.posts.views, 100), "hot")
              .when(gte(state.posts.views, 10), "warm")
              .else("cold"),
            score: caseWhen(gte(state.posts.views, 50), 1).else(0),
            big: caseWhen(gte(state.posts.views, 50), true).else(false),
            open: caseWhen(gte(state.posts.views, 50), "yes"),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((result) => [result.heat, result.score, result.big, result.open])).toEqual([
          ["hot", 1, true, Option.some("yes")],
          ["warm", 0, false, Option.none()],
          ["cold", 0, false, Option.none()],
          ["warm", 1, true, Option.some("yes")],
          ["warm", 0, false, Option.none()],
        ]);
      }),
    );

    seeded("simple CASE with expression results", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            label: caseOf(state.posts.status)
              .when("published", state.posts.title)
              .when("draft", "(draft)")
              .else(Option.none()),
            rank: caseOf(state.posts.status).when("draft", 0).when("published", 1).else(2),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows).toEqual([
          { label: Option.some("Effect"), rank: 1 },
          { label: Option.some("(draft)"), rank: 0 },
          { label: Option.some("Hello world"), rank: 1 },
          { label: Option.some("(draft)"), rank: 0 },
          { label: Option.some("SQL"), rank: 1 },
        ]);
      }),
    );

    seeded("CASE in where and order by", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(eq(caseWhen(gte(state.posts.views, 30), "big").else("small"), "big"))
          .orderBy(asc(caseOf(state.posts.status).when("published", 0).else(1)), state.posts.id);
        expect(rows.map((result) => result.title)).toEqual(["Effect", "SQL", "Prisma"]);
      }),
    );

    seeded("cast to a column type of the dialect", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            views: cast(state.posts.views, h.columns.text()),
            age: cast(state.users.age, h.columns.text()),
          })
          .from(state.posts)
          .innerJoin(state.users, eq(state.posts.authorId, state.users.id))
          .orderBy(state.posts.id)
          .limit(4);
        expect(rows).toEqual([
          { views: "100", age: Option.some("36") },
          { views: "10", age: Option.some("36") },
          { views: "0", age: Option.some("25") },
          { views: "50", age: Option.none() },
        ]);
      }),
    );

    seeded("order by with NULLS FIRST / LAST", (db, state) =>
      Effect.gen(function* () {
        const first = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(asc(state.users.age, { nulls: "first" }));
        expect(first.map((result) => result.name)).toEqual(["Cy", "Bob", "Ada", "Dee"]);
        const last = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(desc(state.users.age, { nulls: "last" }));
        expect(last.map((result) => result.name)).toEqual(["Dee", "Ada", "Bob", "Cy"]);
      }),
    );

    seeded("sumDistinct and avgDistinct", (db, state) =>
      Effect.gen(function* () {
        const result = yield* db
          .select({
            sum: sumDistinct(state.posts.authorId),
            avg: avgDistinct(state.posts.authorId),
          })
          .from(state.posts)
          .one();
        expect(result.sum).toEqual(Option.some(6));
        expect(yield* Effect.fromOption(result.avg)).toBeCloseTo(2, 5);
      }),
    );

    seeded("row values: keyset comparisons and tuple IN lists", (db, state) =>
      Effect.gen(function* () {
        const key = row(state.posts.authorId, state.posts.views);
        expectTypeOf(key).toEqualTypeOf<
          import("@thomasfosterau/effect-orm/Expr").Expr<readonly [number, number], "posts">
        >();
        // Keyset pagination: the posts after (author 1, 30 views).
        const after = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(gt(key, [1, 30]))
          .orderBy(asc(state.posts.authorId), asc(state.posts.views));
        expect(after.map((result) => result.title)).toEqual(["Effect", "Hello world", "Prisma"]);
        const drafts = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(
            inArray(row(state.posts.authorId, state.posts.status), [
              [1, "draft"],
              [3, "draft"],
            ]),
          )
          .orderBy(asc(state.posts.title));
        expect(drafts.map((draft) => draft.title)).toEqual(["Drizzle", "Prisma"]);
        // A row compared with a row.
        const own = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .innerJoin(
            state.users,
            eq(row(state.users.id, state.users.name), row(state.posts.authorId, state.users.name)),
          )
          .where(eq(state.users.name, "Bob"));
        expect(own).toEqual([{ title: "Hello world" }]);
        expect(() =>
          db
            .select()
            .from(state.posts)
            // @ts-expect-error a row of 2 values compared with 1: eq checks at run time too.
            .where(eq(key, [1]))
            .toSQL(),
        ).toThrow("A row of 2 values");
      }),
    );
  });
};
