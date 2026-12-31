/**
 * Aggregates, GROUP BY and HAVING.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  asc,
  avg,
  count,
  countDistinct,
  countOf,
  desc,
  eq,
  gt,
  max,
  min,
  stringAgg,
  sum,
} from "@thomasfosterau/effect-orm";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const aggregates = (h: Harness) => {
  const { seeded, test } = fixture(h);

  describe("aggregates", () => {
    seeded("count(*), count(column) skips nulls, countDistinct", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            all: count(),
            withAge: count(state.users.age),
            withBio: count(state.users.bio),
          })
          .from(state.users)
          .one();
        expect(row).toEqual({ all: 4, withAge: 3, withBio: 2 });
        const authors = yield* db
          .select({ n: countDistinct(state.posts.authorId) })
          .from(state.posts)
          .one();
        expect(authors).toEqual({ n: 3 });
      }),
    );

    seeded("db.count, and countOf as a correlated expression", (db, state) =>
      Effect.gen(function* () {
        expect(yield* db.count(state.users)).toBe(4);
        expect(yield* db.count(state.posts, eq(state.posts.authorId, 1))).toBe(3);
        expect(yield* db.count(state.posts, gt(state.posts.id, 1000))).toBe(0);
        const perUser = yield* db
          .select({
            name: state.users.name,
            posts: countOf(state.posts, eq(state.posts.authorId, state.users.id)),
          })
          .from(state.users)
          .orderBy(asc(state.users.id));
        expect(perUser).toEqual([
          { name: "Ada", posts: 3 },
          { name: "Bob", posts: 1 },
          { name: "Cy", posts: 1 },
          { name: "Dee", posts: 0 },
        ]);
        const busy = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(gt(countOf(state.posts, eq(state.posts.authorId, state.users.id)), 1));
        expect(busy).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("sum, avg, min, max over integers", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sum: sum(state.posts.views),
            avg: avg(state.posts.views),
            min: min(state.posts.views),
            max: max(state.posts.views),
          })
          .from(state.posts)
          .one();
        expect(row).toEqual({
          sum: Option.some(190),
          avg: Option.some(38),
          min: Option.some(0),
          max: Option.some(100),
        });
      }),
    );

    seeded("avg of integers keeps the fraction", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ avg: avg(state.users.age) })
          .from(state.users)
          .one();
        expect(yield* Effect.fromOption(row.avg)).toBeCloseTo(34, 5);
        const posts = yield* db
          .select({ avg: avg(state.posts.views) })
          .from(state.posts)
          .where(eq(state.posts.authorId, 1))
          .one();
        expect(yield* Effect.fromOption(posts.avg)).toBeCloseTo(140 / 3, 5);
      }),
    );

    seeded("sum, avg, min, max over reals ignore nulls", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sum: sum(state.posts.rating),
            avg: avg(state.posts.rating),
            min: min(state.posts.rating),
            max: max(state.posts.rating),
          })
          .from(state.posts)
          .one();
        expect(row).toEqual({
          sum: Option.some(16.5),
          avg: Option.some(4.125),
          min: Option.some(3),
          max: Option.some(5),
        });
      }),
    );

    seeded("min / max decode with the column's schema (strings, timestamps)", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            first: min(state.users.name),
            last: max(state.users.name),
            at: max(state.users.createdAt),
          })
          .from(state.users)
          .one();
        expect(row.first).toEqual(Option.some("Ada"));
        expect(row.last).toEqual(Option.some("Dee"));
        expect(Option.isSome(row.at) && DateTime.isDateTime(row.at.value)).toBe(true);
      }),
    );

    test("aggregates over an empty table: count is 0, the others null", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            n: count(),
            sum: sum(state.posts.views),
            avg: avg(state.posts.views),
            min: min(state.posts.views),
            max: max(state.posts.title),
          })
          .from(state.posts)
          .one();
        expect(row).toEqual({
          n: 0,
          sum: Option.none(),
          avg: Option.none(),
          min: Option.none(),
          max: Option.none(),
        });
      }));

    seeded("groupBy with ordering by an aggregate", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: state.posts.authorId, n: count(), views: sum(state.posts.views) })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .orderBy(desc(count()), state.posts.authorId);
        expect(rows).toEqual([
          { author: 1, n: 3, views: Option.some(140) },
          { author: 2, n: 1, views: Option.some(0) },
          { author: 3, n: 1, views: Option.some(50) },
        ]);
      }),
    );

    seeded("groupBy several columns", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: state.posts.authorId, status: state.posts.status, n: count() })
          .from(state.posts)
          .groupBy(state.posts.authorId, state.posts.status)
          .orderBy(state.posts.authorId, state.posts.status);
        expect(rows).toEqual([
          { author: 1, status: "draft", n: 1 },
          { author: 1, status: "published", n: 2 },
          { author: 2, status: "published", n: 1 },
          { author: 3, status: "draft", n: 1 },
        ]);
      }),
    );

    seeded("having filters groups", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: state.posts.authorId, n: count() })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .having(gt(count(), 1));
        expect(rows).toEqual([{ author: 1, n: 3 }]);
        const byViews = yield* db
          .select({ author: state.posts.authorId })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .having(gt(sum(state.posts.views), 10))
          .orderBy(state.posts.authorId);
        expect(byViews).toEqual([{ author: 1 }, { author: 3 }]);
      }),
    );

    seeded("where, groupBy, having, orderBy and limit together", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: state.posts.authorId, n: count() })
          .from(state.posts)
          .where(gt(state.posts.views, 0))
          .groupBy(state.posts.authorId)
          .having(gt(count(), 0))
          .orderBy(desc(state.posts.authorId))
          .limit(1);
        expect(rows).toEqual([{ author: 3, n: 1 }]);
      }),
    );

    seeded("FILTER (WHERE ...): per aggregate, chained, distinct and windowed", (db, state) =>
      Effect.gen(function* () {
        const published = eq(state.posts.status, "published");
        const row = yield* db
          .select({
            all: count(),
            published: count().filter(published),
            bigViews: sum(state.posts.views).filter(gt(state.posts.views, 20)),
            authors: countDistinct(state.posts.authorId).filter(published),
            both: count().filter(published).filter(gt(state.posts.views, 10)),
          })
          .from(state.posts)
          .one();
        expect(row).toEqual({
          all: 5,
          published: 3,
          bigViews: Option.some(180),
          authors: 2,
          both: 2,
        });
        const perPost = yield* db
          .select({
            n: count()
              .filter(published)
              .over({ partitionBy: [state.posts.authorId] }),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(perPost.map((result) => result.n)).toEqual([2, 2, 1, 0, 2]);
      }),
    );

    seeded("stringAgg: ordered, filtered, and NULL over no rows", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            author: state.posts.authorId,
            titles: stringAgg(state.posts.title, ", ", { orderBy: [asc(state.posts.title)] }),
            published: stringAgg(state.posts.title, "|", {
              orderBy: [desc(state.posts.views)],
            }).filter(eq(state.posts.status, "published")),
          })
          .from(state.posts)
          .groupBy(state.posts.authorId)
          .orderBy(state.posts.authorId);
        expect(rows).toEqual([
          {
            author: 1,
            titles: Option.some("Drizzle, Effect, SQL"),
            published: Option.some("Effect|SQL"),
          },
          { author: 2, titles: Option.some("Hello world"), published: Option.some("Hello world") },
          { author: 3, titles: Option.some("Prisma"), published: Option.none() },
        ]);
        // Unordered, it can be a window function too.
        const own = yield* db
          .select({ t: stringAgg(state.posts.title, ",").over({ partitionBy: [state.posts.id] }) })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(yield* Effect.fromOption(Option.all(own.map((result) => result.t)))).toEqual([
          "Effect",
          "Drizzle",
          "Hello world",
          "Prisma",
          "SQL",
        ]);
      }),
    );

    seeded("a large sum stays exact", (db, state) =>
      Effect.gen(function* () {
        yield* db.update(state.posts).set({ views: 2_000_000_000 }).all();
        const row = yield* db
          .select({ total: sum(state.posts.views) })
          .from(state.posts)
          .one();
        expect(row.total).toEqual(Option.some(10_000_000_000));
      }),
    );
  });
};
