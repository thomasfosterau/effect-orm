/**
 * The functions only one dialect has: `Pg.Postgres` and `Sqlite.Sqlite`. Each
 * runs against its own dialect's harnesses, over the shared tables declared
 * as that dialect's (`Table.of`).
 */
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import { count, eq, gt, isNotNull, lower, sql, upper } from "@thomasfosterau/effect-orm";
import * as Schema from "effect/Schema";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import { type Harness, plain } from "../harness.ts";
import { fixture } from "../schema.ts";

const at = DateTime.makeUnsafe("2026-03-15T13:45:30.250Z");

export const dialectFunctions = (h: Harness) => {
  const { seeded, test } = fixture(h);

  describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
    const { Postgres } = Pg;
    describe("Postgres functions", () => {
      seeded("strings", (db, state) =>
        Effect.gen(function* () {
          const users = Pg.Table.of(state.users);
          const rows = yield* db
            .select({
              initcap: Postgres.initcap(upper(users.name)),
              lpad: Postgres.lpad(users.name, 5, "*"),
              rpad: Postgres.rpad(users.name, 5),
              repeat: Postgres.repeat(users.name, 2),
              reverse: Postgres.reverse(users.name),
              domain: Postgres.splitPart(users.email, "@", 2),
              vowels: Postgres.regexpReplace(users.email, "[aeiou]", "_", "g"),
              first: Postgres.regexpReplace(users.email, "[aeiou]", "_"),
              md5: Postgres.md5(users.name),
              joined: Postgres.concatWs("-", users.name, users.bio, "x"),
              starts: Postgres.matches(users.email, "^a"),
              startsI: Postgres.matches(users.email, "^A", { caseInsensitive: true }),
              ilike: Postgres.ilike(users.name, "a%"),
              startsWith: Postgres.startsWith(users.name, "A"),
            })
            .from(users)
            .where(eq(users.name, "Ada"));
          expect(rows).toEqual([
            {
              initcap: "Ada",
              lpad: "**Ada",
              rpad: "Ada  ",
              repeat: "AdaAda",
              reverse: "adA",
              domain: "example.com",
              vowels: "_d_@_x_mpl_.c_m",
              first: "_da@example.com",
              md5: "1a382809b7c03f686e12dd15677c5497",
              joined: "Ada-Mathematician-x",
              starts: true,
              startsI: true,
              ilike: true,
              startsWith: true,
            },
          ]);
          const [bob] = yield* db
            .select({ joined: Postgres.concatWs("-", users.name, users.bio, "x") })
            .from(users)
            .where(eq(users.name, "Bob"));
          expect(bob).toEqual({ joined: "Bob-x" });
        }),
      );

      test("time", (db, state) =>
        Effect.gen(function* () {
          yield* db.insert(state.samples).values({ ts: at, int: 1 });
          const samples = Pg.Table.of(state.samples);
          const [row] = yield* db
            .select({
              day: Postgres.dateTrunc("day", samples.ts, "UTC"),
              year: Postgres.extract("year", samples.ts),
              epoch: Postgres.extract("epoch", samples.ts),
              text: Postgres.toChar(samples.ts, "YYYY"),
              zero: Postgres.toTimestamp(0),
              clock: Postgres.clockTimestamp(),
              type: Postgres.pgTypeof(samples.int),
            })
            .from(samples);
          expect(plain(row)).toMatchObject({
            year: 2026,
            epoch: 1773582330.25,
            text: "2026",
            type: "integer",
          });
          expect(row && DateTime.formatIso(yield* Effect.fromOption(row.day))).toBe(
            "2026-03-15T00:00:00.000Z",
          );
          expect(row && DateTime.toEpochMillis(row.zero)).toBe(0);
          expect(row && DateTime.toEpochMillis(row.clock)).toBeGreaterThan(0);
          const [nulls] = yield* db
            .insert(state.samples)
            .values({ int: 2 })
            .returning({ id: state.samples.id });
          assert.isDefined(nulls);
          const [empty] = yield* db
            .select({ day: Postgres.dateTrunc("hour", samples.ts) })
            .from(samples)
            .where(eq(samples.id, nulls.id));
          expect(plain(empty)).toEqual({ day: null });
          // @ts-expect-error not a time unit: dateTrunc checks at run time too.
          expect(() => Postgres.dateTrunc("fortnight", samples.ts)).toThrow("Unknown time unit");
        }));

      test("values", (db, state) =>
        Effect.gen(function* () {
          yield* db.insert(state.samples).values({ int: 1 });
          const samples = Pg.Table.of(state.samples);
          const [row] = yield* db
            .select({ id: Postgres.genRandomUuid(), n: Postgres.random() })
            .from(samples);
          expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
          expect(row?.n).toBeGreaterThanOrEqual(0);
          expect(row?.n).toBeLessThan(1);
        }));
    });
  });

  describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
    const { Postgres } = Pg;
    describe("Postgres aggregates", () => {
      seeded("statistics and ordered-set aggregates", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          // views by id: 100, 10, 0, 50, 30
          const row = yield* db
            .select({
              varPop: Postgres.varPop(posts.views),
              variance: Postgres.variance(posts.views),
              stddevPop: Postgres.stddevPop(posts.views),
              covarPop: Postgres.covarPop(posts.views, posts.id),
              covarSamp: Postgres.covarSamp(posts.views, posts.id),
              slope: Postgres.regrSlope(posts.views, posts.id),
              median: Postgres.percentileCont(0.5, posts.views),
              quartile: Postgres.percentileCont(0.25, posts.views),
              top: Postgres.percentileCont(0.25, posts.views, { direction: "desc" }),
              disc: Postgres.percentileDisc(0.5, posts.title),
              mode: Postgres.mode(posts.status),
              draftMedian: Postgres.percentileCont(0.5, posts.views).filter(
                eq(posts.status, "draft"),
              ),
            })
            .from(posts)
            .one();
          expect(plain(row)).toMatchObject({
            varPop: 1256,
            variance: 1570,
            covarPop: -20,
            covarSamp: -25,
            slope: -10,
            median: 30,
            quartile: 10,
            top: 50,
            disc: "Hello world",
            mode: "published",
            draftMedian: 30,
          });
          expect(plain(row.stddevPop)).toBeCloseTo(Math.sqrt(1256));
          const perPost = yield* db
            .select({ sd: Postgres.stddevPop(posts.views).over({ partitionBy: [posts.authorId] }) })
            .from(posts)
            .where(eq(posts.authorId, 2));
          expect(plain(perPost)).toEqual([{ sd: 0 }]);
          expect(() => Postgres.percentileCont(1.5, posts.views)).toThrow("fraction from 0 to 1");
        }),
      );

      seeded("ANY and ALL over a subquery or an array", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const users = Pg.Table.of(state.users);
          const admins = db.select({ id: users.id }).from(users).where(eq(users.isAdmin, true));
          const byAdmins = yield* db
            .select({ title: posts.title })
            .from(posts)
            .where(eq(posts.authorId, Postgres.any(admins)))
            .orderBy(posts.title);
          expect(byAdmins.map((byAdmin) => byAdmin.title)).toEqual(["Drizzle", "Effect", "SQL"]);
          // Ages 36, 25, 41 (Cy's is NULL, so left out).
          const ages = db.select({ age: users.age }).from(users).where(isNotNull(users.age));
          const popular = yield* db
            .select({ title: posts.title })
            .from(posts)
            .where(gt(posts.views, Postgres.all(ages)))
            .orderBy(posts.title);
          expect(popular.map((result) => result.title)).toEqual(["Effect", "Prisma"]);
          const picks = sql`ARRAY[10, 30]`.as(Schema.Array(Schema.Finite));
          const picked = yield* db
            .select({ title: posts.title })
            .from(posts)
            .where(eq(posts.views, Postgres.any(picks)))
            .orderBy(posts.title);
          expect(picked.map((result) => result.title)).toEqual(["Drizzle", "SQL"]);
        }),
      );

      seeded("ROLLUP, CUBE, GROUPING SETS and GROUPING()", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const rows = yield* db
            .select({
              author: posts.authorId,
              status: posts.status,
              n: count(),
              g: Postgres.grouping(posts.authorId, posts.status),
            })
            .from(posts)
            .groupBy(Postgres.rollup(posts.authorId, posts.status));
          expectTypeOf(rows).toEqualTypeOf<
            ReadonlyArray<{
              readonly author: Option.Option<number>;
              readonly status: Option.Option<"draft" | "published" | "archived">;
              readonly n: number;
              readonly g: number;
            }>
          >();
          // 4 (author, status) groups, 3 author subtotals, 1 grand total.
          expect(rows).toHaveLength(8);
          expect(rows).toContainEqual({ author: Option.none(), status: Option.none(), n: 5, g: 3 });
          expect(rows).toContainEqual({
            author: Option.some(1),
            status: Option.none(),
            n: 3,
            g: 1,
          });
          expect(rows).toContainEqual({
            author: Option.some(1),
            status: Option.some("published"),
            n: 2,
            g: 0,
          });
          const sets = yield* db
            .select({ status: posts.status, n: count() })
            .from(posts)
            .groupBy(Postgres.groupingSets([posts.status], []))
            .orderBy(posts.status);
          expect(sets).toEqual([
            { status: Option.some("draft"), n: 2 },
            { status: Option.some("published"), n: 3 },
            { status: Option.none(), n: 5 },
          ]);
          const cubed = yield* db
            .select({ author: posts.authorId, status: posts.status, n: count() })
            .from(posts)
            .groupBy(Postgres.cube(posts.authorId, posts.status));
          // 4 groups, 3 author totals, 2 status totals, 1 grand total.
          expect(cubed).toHaveLength(10);
        }),
      );

      seeded("hypothetical-set aggregates", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          // views sorted: 0, 10, 30, 50, 100
          const row = yield* db
            .select({
              rank: Postgres.hypotheticalRank(40, posts.views),
              tie: Postgres.hypotheticalRank(30, posts.views),
              dense: Postgres.hypotheticalDenseRank(30, posts.views),
              desc: Postgres.hypotheticalRank(40, posts.views, { direction: "desc" }),
              percent: Postgres.hypotheticalPercentRank(40, posts.views),
              cume: Postgres.hypotheticalCumeDist(40, posts.views),
              drafts: Postgres.hypotheticalRank(40, posts.views).filter(eq(posts.status, "draft")),
            })
            .from(posts)
            .one();
          expectTypeOf(row.rank).toEqualTypeOf<number>();
          expect(row).toEqual({
            rank: 4,
            tie: 3,
            dense: 3,
            desc: 3,
            percent: 0.6,
            cume: 4 / 6,
            drafts: 2,
          });
        }),
      );

      seeded("arrayAgg, boolAnd, boolOr", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const rows = yield* db
            .select({
              author: posts.authorId,
              views: Postgres.arrayAgg(posts.views, { orderBy: [posts.id] }),
              titles: Postgres.arrayAgg(posts.title, { orderBy: [posts.title] }).filter(
                eq(posts.status, "published"),
              ),
              allViewed: Postgres.boolAnd(gt(posts.views, 5)),
              anyPublished: Postgres.boolOr(eq(posts.status, "published")),
            })
            .from(posts)
            .groupBy(posts.authorId)
            .orderBy(posts.authorId);
          expect(plain(rows)).toEqual([
            {
              author: 1,
              views: [100, 10, 30],
              titles: ["Effect", "SQL"],
              allViewed: true,
              anyPublished: true,
            },
            {
              author: 2,
              views: [0],
              titles: ["Hello world"],
              allViewed: false,
              anyPublished: true,
            },
            { author: 3, views: [50], titles: null, allViewed: true, anyPublished: false },
          ]);
          const windowed = yield* db
            .select({ ids: Postgres.arrayAgg(posts.id).over({ partitionBy: [posts.id] }) })
            .from(posts)
            .orderBy(posts.id);
          expect(plain(windowed.map((result) => result.ids))).toEqual([[1], [2], [3], [4], [5]]);
        }),
      );
    });
  });

  describe.runIf(h.dialect.name === "sqlite")("on SQLite", () => {
    const { Sqlite: Lite } = Sqlite;
    describe("SQLite functions", () => {
      test("time", (db, state) =>
        Effect.gen(function* () {
          yield* db.insert(state.samples).values({ ts: at });
          const samples = Sqlite.Table.of(state.samples);
          const [row] = yield* db
            .select({
              month: Lite.strftime("%Y-%m", samples.ts),
              stamp: Lite.strftime("%H:%M:%f", samples.ts),
              date: Lite.date(samples.ts),
              time: Lite.time(samples.ts),
              start: Lite.datetime(samples.ts, "start of month"),
              next: Lite.date(samples.ts, "+1 day"),
              julian: Lite.julianday(samples.ts),
            })
            .from(samples);
          expect(plain(row)).toMatchObject({
            month: "2026-03",
            stamp: "13:45:30.250",
            date: "2026-03-15",
            time: "13:45:30",
            start: "2026-03-01 00:00:00",
            next: "2026-03-16",
          });
          expect(plain(row?.julian)).toBeCloseTo(2461115.073, 3);
        }));

      seeded("strings and values", (db, state) =>
        Effect.gen(function* () {
          const users = Sqlite.Table.of(state.users);
          const rows = yield* db
            .select({
              printf: Lite.printf("%s is %d", users.name, users.age),
              padded: Lite.printf("%06.2f", 2.25),
              glob: Lite.glob(users.email, "b*"),
              globCase: Lite.glob(users.email, "B*"),
              hex: Lite.hex(users.name),
              quote: Lite.quote(users.bio),
              type: Lite.typeOf(users.age),
              nullType: Lite.typeOf(users.bio),
              unicode: Lite.unicode(lower(users.name)),
            })
            .from(users)
            .where(eq(users.name, "Bob"));
          expect(rows).toEqual([
            {
              printf: "Bob is 25",
              padded: "002.25",
              glob: true,
              globCase: false,
              hex: "426F62",
              quote: "NULL",
              type: "integer",
              nullType: "null",
              unicode: 98,
            },
          ]);
        }),
      );

      test("the connection", (db, state) =>
        Effect.gen(function* () {
          yield* db.insert(state.samples).values([{ int: 1 }, { int: 2 }]);
          const samples = Sqlite.Table.of(state.samples);
          const [row] = yield* db
            .select({
              changes: Lite.changes(),
              total: Lite.totalChanges(),
              last: Lite.lastInsertRowid(),
              version: Lite.version(),
              blob: Lite.randomblob(4),
            })
            .from(samples)
            .limit(1);
          expect(row?.changes).toBe(2);
          expect(row?.total).toBeGreaterThanOrEqual(2);
          expect(row?.last).toBeGreaterThanOrEqual(2);
          expect(row?.version).toMatch(/^3\./);
          expect(row?.blob).toHaveLength(4);
        }));
    });
  });
};
