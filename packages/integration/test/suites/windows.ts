/**
 * Window functions: ranking, offsets, values, aggregates over windows, frames.
 * Over the seeded posts (by id): Effect (Ada, 100 views, published), Drizzle
 * (Ada, 10, draft), Hello world (Bob, 0, published), Prisma (Cy, 50, draft),
 * SQL (Ada, 30, published).
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import {
  asc,
  avg,
  count,
  cumeDist,
  denseRank,
  desc,
  eq,
  firstValue,
  Json,
  lag,
  lastValue,
  lead,
  max,
  nthValue,
  ntile,
  percentRank,
  rank,
  rowNumber,
  sum,
} from "@thomasfosterau/effect-orm";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const windows = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("window functions", () => {
    seeded("ranking within partitions", (db, s) =>
      Effect.gen(function* () {
        const byViews = { partitionBy: [s.posts.authorId], orderBy: [desc(s.posts.views)] };
        const q = db
          .select({
            title: s.posts.title,
            n: rowNumber().over(byViews),
            rank: rank().over({ orderBy: [s.posts.status] }),
            dense: denseRank().over({ orderBy: [s.posts.status] }),
            half: ntile(2).over({ orderBy: [s.posts.id] }),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(q.toSQL().sql).toContain(
          `row_number() OVER (PARTITION BY "posts"."author_id" ORDER BY "posts"."views" DESC)`,
        );
        expect(yield* q).toEqual([
          { title: "Effect", n: 1, rank: 3, dense: 2, half: 1 },
          { title: "Drizzle", n: 3, rank: 1, dense: 1, half: 1 },
          { title: "Hello world", n: 1, rank: 3, dense: 2, half: 1 },
          { title: "Prisma", n: 1, rank: 1, dense: 1, half: 2 },
          { title: "SQL", n: 2, rank: 3, dense: 2, half: 2 },
        ]);
      }),
    );

    seeded("distribution", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            title: s.posts.title,
            pct: percentRank().over({ orderBy: [s.posts.views] }),
            cume: cumeDist().over({ orderBy: [s.posts.views] }),
          })
          .from(s.posts)
          .orderBy(s.posts.views);
        expect(rows).toEqual([
          { title: "Hello world", pct: 0, cume: 0.2 },
          { title: "Drizzle", pct: 0.25, cume: 0.4 },
          { title: "SQL", pct: 0.5, cume: 0.6 },
          { title: "Prisma", pct: 0.75, cume: 0.8 },
          { title: "Effect", pct: 1, cume: 1 },
        ]);
      }),
    );

    seeded("aggregates over windows and frames", (db, s) =>
      Effect.gen(function* () {
        const byId = { orderBy: [s.posts.id] };
        const rows = yield* db
          .select({
            running: sum(s.posts.views).over({
              ...byId,
              frame: { rows: ["unboundedPreceding", "currentRow"] },
            }),
            perAuthor: sum(s.posts.views).over({ partitionBy: [s.posts.authorId] }),
            total: count().over(),
            moving: avg(s.posts.views).over({
              ...byId,
              frame: { rows: [{ preceding: 1 }, { following: 1 }] },
            }),
            peers: sum(s.posts.views).over({
              orderBy: [s.posts.status],
              frame: { groups: ["currentRow", "currentRow"] },
            }),
            top: max(s.posts.views).over({ partitionBy: [s.posts.status] }),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => Option.getOrNull(r.running))).toEqual([100, 110, 110, 160, 190]);
        expect(rows.map((r) => Option.getOrNull(r.perAuthor))).toEqual([140, 140, 0, 50, 140]);
        expect(rows.map((r) => r.total)).toEqual([5, 5, 5, 5, 5]);
        const moving = [55, 110 / 3, 20, 80 / 3, 40];
        const actual = yield* Effect.fromOption(Option.all(rows.map((r) => r.moving)));
        actual.forEach((value, i) => expect(value).toBeCloseTo(Arr.getUnsafe(moving, i), 6));
        expect(rows.map((r) => Option.getOrNull(r.peers))).toEqual([130, 60, 130, 60, 130]);
        expect(rows.map((r) => Option.getOrNull(r.top))).toEqual([100, 50, 100, 50, 100]);
      }),
    );

    seeded("offsets and values", (db, s) =>
      Effect.gen(function* () {
        const byId = { orderBy: [s.posts.id] };
        const whole = {
          ...byId,
          frame: { rows: ["unboundedPreceding", "unboundedFollowing"] },
        } as const;
        const rows = yield* db
          .select({
            previous: lag(s.posts.title).over(byId),
            twoBack: lag(s.posts.views, 2).over(byId),
            next: lead(s.posts.views, 1, -1).over(byId),
            first: firstValue(s.posts.title).over(byId),
            last: lastValue(s.posts.title).over(whole),
            second: nthValue(s.posts.title, 2).over(whole),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => Option.getOrNull(r.previous))).toEqual([
          null,
          "Effect",
          "Drizzle",
          "Hello world",
          "Prisma",
        ]);
        expect(rows.map((r) => Option.getOrNull(r.twoBack))).toEqual([null, null, 100, 10, 0]);
        expect(rows.map((r) => r.next)).toEqual([10, 0, 50, 30, -1]);
        expect(new Set(rows.map((r) => r.first))).toEqual(new Set(["Effect"]));
        expect(new Set(rows.map((r) => Option.getOrNull(r.last)))).toEqual(new Set(["SQL"]));
        expect(new Set(rows.map((r) => Option.getOrNull(r.second)))).toEqual(new Set(["Drizzle"]));
      }),
    );

    seeded("ordering by a window function, and filtering on one in a subquery", (db, s) =>
      Effect.gen(function* () {
        const reversed = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .orderBy(desc(rowNumber().over({ orderBy: [s.posts.id] })));
        expect(reversed.map((r) => r.title)).toEqual([
          "SQL",
          "Prisma",
          "Hello world",
          "Drizzle",
          "Effect",
        ]);
        const ranked = db
          .select({
            title: s.posts.title,
            r: rowNumber().over({
              partitionBy: [s.posts.authorId],
              orderBy: [desc(s.posts.views)],
            }),
          })
          .from(s.posts)
          .as("ranked");
        const top = yield* db
          .select({ title: ranked.title })
          .from(ranked)
          .where(eq(ranked.r, 1))
          .orderBy(asc(ranked.title));
        expect(top.map((r) => r.title)).toEqual(["Effect", "Hello world", "Prisma"]);
      }),
    );

    seeded("JSON values, empty frames and outer joins", (db, s) =>
      Effect.gen(function* () {
        const a = { tags: ["a"], featured: true };
        const b = { tags: ["b"], featured: false };
        yield* db.insert(s.documents).values([{ meta: a }, { meta: b }]);
        const byId = { orderBy: [s.documents.id] };
        const docs = yield* db
          .select({
            id: s.documents.id,
            first: firstValue(s.documents.meta).over(byId),
            // A JSON expression is selected as text on Postgres; so is its window.
            obj: lastValue(Json.object({ id: s.documents.id, meta: s.documents.meta })).over(byId),
            prev: lag(s.documents.meta).over(byId),
            prevOr: lag(s.documents.meta, 1, a).over(byId),
            // Empty on the first row: the frame ends before it starts.
            before: firstValue(s.documents.meta).over({
              ...byId,
              frame: { rows: [{ preceding: 1 }, { preceding: 1 }] },
            }),
          })
          .from(s.documents)
          .orderBy(s.documents.id);
        const [one, two] = docs.map((d) => d.id);
        expect(docs).toEqual([
          {
            id: one,
            first: a,
            obj: { id: one, meta: a },
            prev: Option.none(),
            prevOr: a,
            before: Option.none(),
          },
          {
            id: two,
            first: a,
            obj: { id: two, meta: b },
            prev: Option.some(a),
            prevOr: a,
            before: Option.some(a),
          },
        ]);

        // Dee has no posts: count and rank stay numbers, lag is NULL.
        const perUser = yield* db
          .select({
            name: s.users.name,
            n: count(s.posts.id).over({ partitionBy: [s.users.id] }),
            r: rank().over({ orderBy: [s.posts.id] }),
            prev: lag(s.posts.views).over({ orderBy: [s.posts.id] }),
          })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .where(eq(s.users.name, "Dee"));
        expect(perUser).toEqual([{ name: "Dee", n: 0, r: 1, prev: Option.none() }]);
      }),
    );

    seeded("frames may exclude the current row, its peers or ties", (db, s) =>
      Effect.gen(function* () {
        // Partition by author; views desc. Ada: 100, 30, 10. Bob: 0. Cy: 50.
        const whole = { rows: ["unboundedPreceding", "unboundedFollowing"] } as const;
        const byAuthor = { partitionBy: [s.posts.authorId], orderBy: [s.posts.id] };
        const rows = yield* db
          .select({
            others: sum(s.posts.views).over({
              ...byAuthor,
              frame: { ...whole, exclude: "currentRow" },
            }),
            all: sum(s.posts.views).over({ ...byAuthor, frame: { ...whole, exclude: "noOthers" } }),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        // by id: Effect 100 (Ada), Drizzle 10 (Ada), Hello 0 (Bob), Prisma 50 (Cy), SQL 30 (Ada)
        expect(rows.map((r) => Option.getOrNull(r.others))).toEqual([40, 130, null, null, 110]);
        expect(rows.map((r) => Option.getOrNull(r.all))).toEqual([140, 140, 0, 50, 140]);
        // Peers: rows with the same status. GROUP leaves out the whole peer
        // group, TIES only the others in it.
        const byStatus = {
          orderBy: [s.posts.status],
          frame: { range: ["unboundedPreceding", "unboundedFollowing"] },
        } as const;
        const peers = yield* db
          .select({
            group: count(s.posts.id).over({
              ...byStatus,
              frame: { ...byStatus.frame, exclude: "group" },
            }),
            ties: count(s.posts.id).over({
              ...byStatus,
              frame: { ...byStatus.frame, exclude: "ties" },
            }),
          })
          .from(s.posts)
          .orderBy(s.posts.id);
        // published: Effect, Hello, SQL (3); draft: Drizzle, Prisma (2)
        expect(peers.map((r) => r.group)).toEqual([2, 3, 2, 3, 2]);
        expect(peers.map((r) => r.ties)).toEqual([3, 4, 3, 4, 3]);
      }),
    );

    seeded("frame offsets are checked", (_db, s) =>
      Effect.sync(() => {
        expect(() => sum(s.posts.views).over({ frame: { rows: [{ preceding: -1 }] } })).toThrow(
          "A frame offset must be a whole number",
        );
        expect(() => ntile(0)).toThrow("ntile takes a whole number");
        expect(() => nthValue(s.posts.title, 0)).toThrow("nth_value takes a row number");
      }),
    );
  });
};
