/**
 * Window functions: ranking, offsets, values, aggregates over windows, frames.
 * Over the seeded posts (by id): Effect (Ada, 100 views, published), Drizzle
 * (Ada, 10, draft), Hello world (Bob, 0, published), Prisma (Cy, 50, draft),
 * SQL (Ada, 30, published).
 */
import * as Array from "effect/Array";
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
    seeded("ranking within partitions", (db, state) =>
      Effect.gen(function* () {
        const byViews = { partitionBy: [state.posts.authorId], orderBy: [desc(state.posts.views)] };
        const selectQuery = db
          .select({
            title: state.posts.title,
            n: rowNumber().over(byViews),
            rank: rank().over({ orderBy: [state.posts.status] }),
            dense: denseRank().over({ orderBy: [state.posts.status] }),
            half: ntile(2).over({ orderBy: [state.posts.id] }),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(selectQuery.toSQL().sql).toContain(
          `row_number() OVER (PARTITION BY "posts"."author_id" ORDER BY "posts"."views" DESC)`,
        );
        expect(yield* selectQuery).toEqual([
          { title: "Effect", n: 1, rank: 3, dense: 2, half: 1 },
          { title: "Drizzle", n: 3, rank: 1, dense: 1, half: 1 },
          { title: "Hello world", n: 1, rank: 3, dense: 2, half: 1 },
          { title: "Prisma", n: 1, rank: 1, dense: 1, half: 2 },
          { title: "SQL", n: 2, rank: 3, dense: 2, half: 2 },
        ]);
      }),
    );

    seeded("distribution", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            title: state.posts.title,
            pct: percentRank().over({ orderBy: [state.posts.views] }),
            cume: cumeDist().over({ orderBy: [state.posts.views] }),
          })
          .from(state.posts)
          .orderBy(state.posts.views);
        expect(rows).toEqual([
          { title: "Hello world", pct: 0, cume: 0.2 },
          { title: "Drizzle", pct: 0.25, cume: 0.4 },
          { title: "SQL", pct: 0.5, cume: 0.6 },
          { title: "Prisma", pct: 0.75, cume: 0.8 },
          { title: "Effect", pct: 1, cume: 1 },
        ]);
      }),
    );

    seeded("aggregates over windows and frames", (db, state) =>
      Effect.gen(function* () {
        const byId = { orderBy: [state.posts.id] };
        const rows = yield* db
          .select({
            running: sum(state.posts.views).over({
              ...byId,
              frame: { rows: ["unboundedPreceding", "currentRow"] },
            }),
            perAuthor: sum(state.posts.views).over({ partitionBy: [state.posts.authorId] }),
            total: count().over(),
            moving: avg(state.posts.views).over({
              ...byId,
              frame: { rows: [{ preceding: 1 }, { following: 1 }] },
            }),
            peers: sum(state.posts.views).over({
              orderBy: [state.posts.status],
              frame: { groups: ["currentRow", "currentRow"] },
            }),
            top: max(state.posts.views).over({ partitionBy: [state.posts.status] }),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((row) => Option.getOrNull(row.running))).toEqual([100, 110, 110, 160, 190]);
        expect(rows.map((row) => Option.getOrNull(row.perAuthor))).toEqual([140, 140, 0, 50, 140]);
        expect(rows.map((row) => row.total)).toEqual([5, 5, 5, 5, 5]);
        const moving = [55, 110 / 3, 20, 80 / 3, 40];
        const actual = yield* Effect.fromOption(Option.all(rows.map((row) => row.moving)));
        actual.forEach((value, index) =>
          expect(value).toBeCloseTo(Array.getUnsafe(moving, index), 6),
        );
        expect(rows.map((row) => Option.getOrNull(row.peers))).toEqual([130, 60, 130, 60, 130]);
        expect(rows.map((row) => Option.getOrNull(row.top))).toEqual([100, 50, 100, 50, 100]);
      }),
    );

    seeded("offsets and values", (db, state) =>
      Effect.gen(function* () {
        const byId = { orderBy: [state.posts.id] };
        const whole = {
          ...byId,
          frame: { rows: ["unboundedPreceding", "unboundedFollowing"] },
        } as const;
        const rows = yield* db
          .select({
            previous: lag(state.posts.title).over(byId),
            twoBack: lag(state.posts.views, 2).over(byId),
            next: lead(state.posts.views, 1, -1).over(byId),
            first: firstValue(state.posts.title).over(byId),
            last: lastValue(state.posts.title).over(whole),
            second: nthValue(state.posts.title, 2).over(whole),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((row) => Option.getOrNull(row.previous))).toEqual([
          null,
          "Effect",
          "Drizzle",
          "Hello world",
          "Prisma",
        ]);
        expect(rows.map((row) => Option.getOrNull(row.twoBack))).toEqual([null, null, 100, 10, 0]);
        expect(rows.map((row) => row.next)).toEqual([10, 0, 50, 30, -1]);
        expect(Array.dedupe(rows.map((row) => row.first))).toEqual(["Effect"]);
        expect(Array.dedupe(rows.map((row) => row.last))).toEqual([Option.some("SQL")]);
        expect(Array.dedupe(rows.map((row) => row.second))).toEqual([Option.some("Drizzle")]);
      }),
    );

    seeded("ordering by a window function, and filtering on one in a subquery", (db, state) =>
      Effect.gen(function* () {
        const reversed = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .orderBy(desc(rowNumber().over({ orderBy: [state.posts.id] })));
        expect(reversed.map((result) => result.title)).toEqual([
          "SQL",
          "Prisma",
          "Hello world",
          "Drizzle",
          "Effect",
        ]);
        const ranked = db
          .select({
            title: state.posts.title,
            r: rowNumber().over({
              partitionBy: [state.posts.authorId],
              orderBy: [desc(state.posts.views)],
            }),
          })
          .from(state.posts)
          .as("ranked");
        const top = yield* db
          .select({ title: ranked.title })
          .from(ranked)
          .where(eq(ranked.r, 1))
          .orderBy(asc(ranked.title));
        expect(top.map((result) => result.title)).toEqual(["Effect", "Hello world", "Prisma"]);
      }),
    );

    seeded("JSON values, empty frames and outer joins", (db, state) =>
      Effect.gen(function* () {
        const first = { tags: ["a"], featured: true };
        const second = { tags: ["b"], featured: false };
        yield* db.insert(state.documents).values([{ meta: first }, { meta: second }]);
        const byId = { orderBy: [state.documents.id] };
        const docs = yield* db
          .select({
            id: state.documents.id,
            first: firstValue(state.documents.meta).over(byId),
            // A JSON expression is selected as text on Postgres; so is its window.
            obj: lastValue(
              Json.object({ id: state.documents.id, meta: state.documents.meta }),
            ).over(byId),
            prev: lag(state.documents.meta).over(byId),
            prevOr: lag(state.documents.meta, 1, first).over(byId),
            // Empty on the first row: the frame ends before it starts.
            before: firstValue(state.documents.meta).over({
              ...byId,
              frame: { rows: [{ preceding: 1 }, { preceding: 1 }] },
            }),
          })
          .from(state.documents)
          .orderBy(state.documents.id);
        const [one, two] = docs.map((doc) => doc.id);
        expect(docs).toEqual([
          {
            id: one,
            first,
            obj: { id: one, meta: first },
            prev: Option.none(),
            prevOr: first,
            before: Option.none(),
          },
          {
            id: two,
            first,
            obj: { id: two, meta: second },
            prev: Option.some(first),
            prevOr: first,
            before: Option.some(first),
          },
        ]);

        // Dee has no posts: count and rank stay numbers, lag is NULL.
        const perUser = yield* db
          .select({
            name: state.users.name,
            n: count(state.posts.id).over({ partitionBy: [state.users.id] }),
            r: rank().over({ orderBy: [state.posts.id] }),
            prev: lag(state.posts.views).over({ orderBy: [state.posts.id] }),
          })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .where(eq(state.users.name, "Dee"));
        expect(perUser).toEqual([{ name: "Dee", n: 0, r: 1, prev: Option.none() }]);
      }),
    );

    seeded("frames may exclude the current row, its peers or ties", (db, state) =>
      Effect.gen(function* () {
        // Partition by author; views desc. Ada: 100, 30, 10. Bob: 0. Cy: 50.
        const whole = { rows: ["unboundedPreceding", "unboundedFollowing"] } as const;
        const byAuthor = { partitionBy: [state.posts.authorId], orderBy: [state.posts.id] };
        const rows = yield* db
          .select({
            others: sum(state.posts.views).over({
              ...byAuthor,
              frame: { ...whole, exclude: "currentRow" },
            }),
            all: sum(state.posts.views).over({
              ...byAuthor,
              frame: { ...whole, exclude: "noOthers" },
            }),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        // by id: Effect 100 (Ada), Drizzle 10 (Ada), Hello 0 (Bob), Prisma 50 (Cy), SQL 30 (Ada)
        expect(rows.map((row) => Option.getOrNull(row.others))).toEqual([40, 130, null, null, 110]);
        expect(rows.map((row) => Option.getOrNull(row.all))).toEqual([140, 140, 0, 50, 140]);
        // Peers: rows with the same status. GROUP leaves out the whole peer
        // group, TIES only the others in it.
        const byStatus = {
          orderBy: [state.posts.status],
          frame: { range: ["unboundedPreceding", "unboundedFollowing"] },
        } as const;
        const peers = yield* db
          .select({
            group: count(state.posts.id).over({
              ...byStatus,
              frame: { ...byStatus.frame, exclude: "group" },
            }),
            ties: count(state.posts.id).over({
              ...byStatus,
              frame: { ...byStatus.frame, exclude: "ties" },
            }),
          })
          .from(state.posts)
          .orderBy(state.posts.id);
        // published: Effect, Hello, SQL (3); draft: Drizzle, Prisma (2)
        expect(peers.map((peer) => peer.group)).toEqual([2, 3, 2, 3, 2]);
        expect(peers.map((peer) => peer.ties)).toEqual([3, 4, 3, 4, 3]);
      }),
    );

    seeded("frame offsets are checked", (_db, state) =>
      Effect.sync(() => {
        expect(() => sum(state.posts.views).over({ frame: { rows: [{ preceding: -1 }] } })).toThrow(
          "A frame offset must be a whole number",
        );
        expect(() => ntile(0)).toThrow("ntile takes a whole number");
        expect(() => nthValue(state.posts.title, 0)).toThrow("nth_value takes a row number");
      }),
    );
  });
};
