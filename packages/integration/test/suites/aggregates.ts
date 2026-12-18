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
    seeded("count(*), count(column) skips nulls, countDistinct", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            all: count(),
            withAge: count(s.users.age),
            withBio: count(s.users.bio),
          })
          .from(s.users)
          .one();
        expect(row).toEqual({ all: 4, withAge: 3, withBio: 2 });
        const authors = yield* db
          .select({ n: countDistinct(s.posts.authorId) })
          .from(s.posts)
          .one();
        expect(authors).toEqual({ n: 3 });
      }),
    );

    seeded("db.count, and countOf as a correlated expression", (db, s) =>
      Effect.gen(function* () {
        expect(yield* db.count(s.users)).toBe(4);
        expect(yield* db.count(s.posts, eq(s.posts.authorId, 1))).toBe(3);
        expect(yield* db.count(s.posts, gt(s.posts.id, 1000))).toBe(0);
        const perUser = yield* db
          .select({
            name: s.users.name,
            posts: countOf(s.posts, eq(s.posts.authorId, s.users.id)),
          })
          .from(s.users)
          .orderBy(asc(s.users.id));
        expect(perUser).toEqual([
          { name: "Ada", posts: 3 },
          { name: "Bob", posts: 1 },
          { name: "Cy", posts: 1 },
          { name: "Dee", posts: 0 },
        ]);
        const busy = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(gt(countOf(s.posts, eq(s.posts.authorId, s.users.id)), 1));
        expect(busy).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("sum, avg, min, max over integers", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sum: sum(s.posts.views),
            avg: avg(s.posts.views),
            min: min(s.posts.views),
            max: max(s.posts.views),
          })
          .from(s.posts)
          .one();
        expect(row).toEqual({
          sum: Option.some(190),
          avg: Option.some(38),
          min: Option.some(0),
          max: Option.some(100),
        });
      }),
    );

    seeded("avg of integers keeps the fraction", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ avg: avg(s.users.age) })
          .from(s.users)
          .one();
        expect(yield* Effect.fromOption(row.avg)).toBeCloseTo(34, 5);
        const posts = yield* db
          .select({ avg: avg(s.posts.views) })
          .from(s.posts)
          .where(eq(s.posts.authorId, 1))
          .one();
        expect(yield* Effect.fromOption(posts.avg)).toBeCloseTo(140 / 3, 5);
      }),
    );

    seeded("sum, avg, min, max over reals ignore nulls", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sum: sum(s.posts.rating),
            avg: avg(s.posts.rating),
            min: min(s.posts.rating),
            max: max(s.posts.rating),
          })
          .from(s.posts)
          .one();
        expect(row).toEqual({
          sum: Option.some(16.5),
          avg: Option.some(4.125),
          min: Option.some(3),
          max: Option.some(5),
        });
      }),
    );

    seeded("min / max decode with the column's schema (strings, timestamps)", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ first: min(s.users.name), last: max(s.users.name), at: max(s.users.createdAt) })
          .from(s.users)
          .one();
        expect(row.first).toEqual(Option.some("Ada"));
        expect(row.last).toEqual(Option.some("Dee"));
        expect(Option.isSome(row.at) && DateTime.isDateTime(row.at.value)).toBe(true);
      }),
    );

    test("aggregates over an empty table: count is 0, the others null", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            n: count(),
            sum: sum(s.posts.views),
            avg: avg(s.posts.views),
            min: min(s.posts.views),
            max: max(s.posts.title),
          })
          .from(s.posts)
          .one();
        expect(row).toEqual({
          n: 0,
          sum: Option.none(),
          avg: Option.none(),
          min: Option.none(),
          max: Option.none(),
        });
      }));

    seeded("groupBy with ordering by an aggregate", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: s.posts.authorId, n: count(), views: sum(s.posts.views) })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .orderBy(desc(count()), s.posts.authorId);
        expect(rows).toEqual([
          { author: 1, n: 3, views: Option.some(140) },
          { author: 2, n: 1, views: Option.some(0) },
          { author: 3, n: 1, views: Option.some(50) },
        ]);
      }),
    );

    seeded("groupBy several columns", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: s.posts.authorId, status: s.posts.status, n: count() })
          .from(s.posts)
          .groupBy(s.posts.authorId, s.posts.status)
          .orderBy(s.posts.authorId, s.posts.status);
        expect(rows).toEqual([
          { author: 1, status: "draft", n: 1 },
          { author: 1, status: "published", n: 2 },
          { author: 2, status: "published", n: 1 },
          { author: 3, status: "draft", n: 1 },
        ]);
      }),
    );

    seeded("having filters groups", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: s.posts.authorId, n: count() })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .having(gt(count(), 1));
        expect(rows).toEqual([{ author: 1, n: 3 }]);
        const byViews = yield* db
          .select({ author: s.posts.authorId })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .having(gt(sum(s.posts.views), 10))
          .orderBy(s.posts.authorId);
        expect(byViews).toEqual([{ author: 1 }, { author: 3 }]);
      }),
    );

    seeded("where, groupBy, having, orderBy and limit together", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: s.posts.authorId, n: count() })
          .from(s.posts)
          .where(gt(s.posts.views, 0))
          .groupBy(s.posts.authorId)
          .having(gt(count(), 0))
          .orderBy(desc(s.posts.authorId))
          .limit(1);
        expect(rows).toEqual([{ author: 3, n: 1 }]);
      }),
    );

    seeded("FILTER (WHERE ...): per aggregate, chained, distinct and windowed", (db, s) =>
      Effect.gen(function* () {
        const published = eq(s.posts.status, "published");
        const row = yield* db
          .select({
            all: count(),
            published: count().filter(published),
            bigViews: sum(s.posts.views).filter(gt(s.posts.views, 20)),
            authors: countDistinct(s.posts.authorId).filter(published),
            both: count().filter(published).filter(gt(s.posts.views, 10)),
          })
          .from(s.posts)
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
              .over({ partitionBy: [s.posts.authorId] }),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(perPost.map((r) => r.n)).toEqual([2, 2, 1, 0, 2]);
      }),
    );

    seeded("stringAgg: ordered, filtered, and NULL over no rows", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            author: s.posts.authorId,
            titles: stringAgg(s.posts.title, ", ", { orderBy: [asc(s.posts.title)] }),
            published: stringAgg(s.posts.title, "|", { orderBy: [desc(s.posts.views)] }).filter(
              eq(s.posts.status, "published"),
            ),
          })
          .from(s.posts)
          .groupBy(s.posts.authorId)
          .orderBy(s.posts.authorId);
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
          .select({ t: stringAgg(s.posts.title, ",").over({ partitionBy: [s.posts.id] }) })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(yield* Effect.fromOption(Option.all(own.map((r) => r.t)))).toEqual([
          "Effect",
          "Drizzle",
          "Hello world",
          "Prisma",
          "SQL",
        ]);
      }),
    );

    seeded("a large sum stays exact", (db, s) =>
      Effect.gen(function* () {
        yield* db.update(s.posts).set({ views: 2_000_000_000 }).all();
        const row = yield* db
          .select({ total: sum(s.posts.views) })
          .from(s.posts)
          .one();
        expect(row.total).toEqual(Option.some(10_000_000_000));
      }),
    );
  });
};
