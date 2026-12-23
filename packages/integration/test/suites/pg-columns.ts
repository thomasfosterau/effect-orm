import * as Array from "effect/Array";
/**
 * The named Postgres column types: what each driver returns for them, and
 * that every value round-trips through insert, select, defaults and filters.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { Database, eq, sql, Table } from "@thomasfosterau/effect-orm";
import { Column, Interval, Migrator, Pgvector } from "@thomasfosterau/effect-orm-pg";
import * as Schema from "effect/Schema";
import { failure, type Harness, rawQuery, setup, test, plain } from "../harness.ts";

export const postgresColumns = (h: Harness) => {
  const factColumns = {
    id: Column.integer().autoIncrement(),
    day: Column.date().default("2000-01-01"),
    at: Column.date({ mode: "datetime" }).nullable(),
    price: Column.numeric({ precision: 12, scale: 4 }).nullable(),
    ratio: Column.numeric({ mode: "number" }).nullable(),
    raw: Column.numeric({ mode: "string" }).nullable(),
    weight: Column.real().nullable(),
    rank: Column.smallint().nullable(),
    big: Column.bigint({ mode: "bigint" }).default(0n),
    code: Column.varchar({ length: 4 }).nullable(),
    blob: Column.bytea().default(new Uint8Array([0xde, 0xad])),
    doc: Column.tsvector().nullable(),
  };
  const facts = Table.make("facts", factColumns);
  const app = Database.make("pgcolumns", { facts });

  describe("named postgres column types", () => {
    test(h, "every type round-trips", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const at = DateTime.makeUnsafe("2024-02-29T00:00:00Z");
        yield* db.insert(facts).values({
          day: "2024-02-29",
          at,
          price: BigDecimal.fromStringUnsafe("12345678.1234"),
          ratio: 0.25,
          raw: "1.50",
          weight: 1.5,
          rank: -32768,
          big: 9_007_199_254_740_993n,
          code: "ab€d",
          blob: new Uint8Array([0, 1, 254, 255]),
          doc: "a:1 fat:2",
        });
        const row = yield* db.select().from(facts).one();
        expect(plain(row.day)).toBe("2024-02-29");
        expect(Option.map(row.at, DateTime.formatIso)).toEqual(
          Option.some("2024-02-29T00:00:00.000Z"),
        );
        expect(Option.map(row.price, BigDecimal.format)).toEqual(Option.some("12345678.1234"));
        expect(plain(row.ratio)).toBe(0.25);
        expect(plain(row.raw)).toBe("1.50");
        expect(plain(row.weight)).toBe(1.5);
        expect(plain(row.rank)).toBe(-32768);
        expect(plain(row.big)).toBe(9_007_199_254_740_993n);
        expect(plain(row.code)).toBe("ab€d");
        expect(plain(row.blob)).toEqual(new Uint8Array([0, 1, 254, 255]));
        expect(row.blob.constructor).toBe(Uint8Array);
        expect(plain(row.doc)).toBe("'a':1 'fat':2");
      }),
    );

    test(h, "typed defaults are rendered as SQL literals", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(`INSERT INTO facts DEFAULT VALUES`);
        const row = yield* db.select().from(facts).one();
        expect(row.day).toBe("2000-01-01");
        expect(row.big).toBe(0n);
        expect(row.blob).toEqual(new Uint8Array([0xde, 0xad]));
      }),
    );

    test(h, "filters bind each type's encoded value", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(facts).values([
          { day: "2024-01-01", big: 1n, price: BigDecimal.fromStringUnsafe("1.5") },
          { day: "2024-01-02", big: 2n, price: BigDecimal.fromStringUnsafe("2.5") },
        ]);
        const byDay = yield* db
          .select({ big: facts.big })
          .from(facts)
          .where(eq(facts.day, "2024-01-02"));
        expect(byDay).toEqual([{ big: 2n }]);
        const byBig = yield* db.select({ day: facts.day }).from(facts).where(eq(facts.big, 1n));
        expect(byBig).toEqual([{ day: "2024-01-01" }]);
        const byPrice = yield* db
          .select({ day: facts.day })
          .from(facts)
          .where(eq(facts.price, BigDecimal.fromStringUnsafe("2.50")));
        expect(byPrice).toEqual([{ day: "2024-01-02" }]);
      }),
    );

    test(h, "to_tsvector fills a tsvector column", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(`INSERT INTO facts (doc) VALUES (to_tsvector('simple', 'Fat cats'))`);
        const rows = yield* db
          .select({ id: facts.id })
          .from(facts)
          .where(sql`${facts.doc} @@ to_tsquery('simple', ${"cats"})`.as(Schema.Boolean));
        expect(rows).toHaveLength(1);
      }),
    );

    test(h, "values outside a type's range fail to encode, before reaching the database", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const tooLong = yield* failure(db.insert(facts).values({ code: "abcde" }));
        expect(tooLong._tag).toBe("EncodeError");
        const tooBig = yield* failure(db.insert(facts).values({ rank: 40_000 }));
        expect(tooBig._tag).toBe("EncodeError");
      }),
    );

    test(h, "the migrator alters a column between named types", () =>
      Effect.gen(function* () {
        yield* setup(h, app);
        const wider = Table.make("facts", {
          ...factColumns,
          code: Column.varchar({ length: 8 }).nullable(),
          rank: Column.integer().nullable(),
        });
        const plan = yield* Migrator.apply(Database.make("pgcolumns", { facts: wider }));
        expect(plan.statements.join("\n")).toMatch(/ALTER COLUMN "code" TYPE varchar\(8\)/);
      }),
    );

    // pgvector is not in PGlite; the CI servers run the pgvector image.
    describe.runIf(h.name === "postgres")("on Postgres", () => {
      const pgvector = Pgvector.extension.with({ schema: "public" });
      const items = Table.make("items", {
        id: Column.integer().autoIncrement(),
        embedding: Column.vector({ dimensions: 3, extension: pgvector }),
      });
      const vectors = Database.make("vectors", { pgvector, items });

      test(h, "vector columns round-trip, after their extension", () =>
        Effect.gen(function* () {
          const db = yield* setup(h, vectors);
          yield* db.insert(items).values([{ embedding: [1, 2, 3] }, { embedding: [0.5, 0, -1] }]);
          const rows = yield* db
            .select({ embedding: items.embedding })
            .from(items)
            .orderBy(sql`${items.embedding} <-> ${"[1,2,3]"}`.as(Schema.Finite));
          expect(rows).toEqual([{ embedding: [1, 2, 3] }, { embedding: [0.5, 0, -1] }]);
          const wrong = yield* failure(db.insert(items).values({ embedding: [1, 2] }));
          expect(wrong._tag).toBe("EncodeError");
        }),
      );
    });
  });

  const kinds = Table.make("kinds", {
    id: Column.integer().primaryKey(),
    span: Column.interval(),
    wait: Column.interval({ mode: "duration" }).nullable(),
    at: Column.time(),
    atTz: Column.timetz().nullable(),
    local: Column.localTimestamp().nullable(),
    code: Column.char({ length: 3 }).nullable(),
    host: Column.inet().nullable(),
    net: Column.cidr().nullable(),
    mac: Column.macaddr().nullable(),
    mac8: Column.macaddr8().nullable(),
    cost: Column.money().nullable(),
    flags: Column.bit({ length: 4 }).nullable(),
    bits: Column.varbit({ length: 8 }).nullable(),
    doc: Column.xml().nullable(),
    spot: Column.point().nullable(),
    edge: Column.line().nullable(),
    seg: Column.lseg().nullable(),
    area: Column.box().nullable(),
    route: Column.path().nullable(),
    outline: Column.polygon().nullable(),
    ring: Column.circle().nullable(),
  });
  const kindsApp = Database.make("pgkinds", { kinds });

  describe("more postgres column types", () => {
    test(h, "interval, time, network, money, bit, xml and geometric values round-trip", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, kindsApp);
        const span = Interval.make({ years: 1, months: 2, days: -3, hours: 4, seconds: 5.5 });
        yield* db.insert(kinds).values({
          id: 1,
          span,
          wait: Duration.minutes(90),
          at: "10:30:00",
          atTz: "10:30:00+02",
          local: "2024-02-29 10:30:00.123",
          code: "ab",
          host: "192.168.0.1/24",
          net: "10.0.0.0/8",
          mac: "08:00:2b:01:02:03",
          mac8: "08:00:2b:01:02:03:04:05",
          cost: BigDecimal.fromStringUnsafe("1234.56"),
          flags: "1010",
          bits: "101",
          doc: "<a>b</a>",
          spot: { x: 1.5, y: -2 },
          edge: { a: 1, b: -1, c: 0 },
          seg: { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } },
          area: { high: { x: 2, y: 2 }, low: { x: 0, y: 0 } },
          route: {
            points: [
              { x: 0, y: 0 },
              { x: 1, y: 2 },
            ],
            closed: false,
          },
          outline: {
            points: [
              { x: 0, y: 0 },
              { x: 1, y: 0 },
              { x: 0, y: 1 },
            ],
          },
          ring: { center: { x: 1, y: 1 }, radius: 2 },
        });
        yield* db.insert(kinds).values({ id: 2, span: Interval.make({}), at: "00:00:00" });
        const rows = yield* db.select().from(kinds).orderBy(kinds.id);
        const row = Array.getUnsafe(rows, 0);
        const empty = Array.getUnsafe(rows, 1);
        expect(plain(row.span)).toEqual(span);
        expect(Option.map(row.wait, Duration.toMinutes)).toEqual(Option.some(90));
        expect(plain(row.at)).toBe("10:30:00");
        expect(plain(row.atTz)).toBe("10:30:00+02");
        expect(plain(row.local)).toBe("2024-02-29 10:30:00.123");
        // Read as text, which drops the padding.
        expect(plain(row.code)).toBe("ab");
        expect(plain(row.host)).toBe("192.168.0.1/24");
        expect(plain(row.net)).toBe("10.0.0.0/8");
        expect(plain(row.mac)).toBe("08:00:2b:01:02:03");
        expect(plain(row.mac8)).toBe("08:00:2b:01:02:03:04:05");
        expect(Option.map(row.cost, BigDecimal.format)).toEqual(Option.some("1234.56"));
        expect(plain(row.flags)).toBe("1010");
        expect(plain(row.bits)).toBe("101");
        expect(plain(row.doc)).toBe("<a>b</a>");
        expect(plain(row.spot)).toEqual({ x: 1.5, y: -2 });
        expect(plain(row.edge)).toEqual({ a: 1, b: -1, c: 0 });
        expect(plain(row.seg)).toEqual({ start: { x: 0, y: 0 }, end: { x: 1, y: 1 } });
        expect(plain(row.area)).toEqual({ high: { x: 2, y: 2 }, low: { x: 0, y: 0 } });
        expect(plain(row.route)).toEqual({
          points: [
            { x: 0, y: 0 },
            { x: 1, y: 2 },
          ],
          closed: false,
        });
        expect(plain(row.outline)).toEqual({
          points: [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
            { x: 0, y: 1 },
          ],
        });
        expect(plain(row.ring)).toEqual({ center: { x: 1, y: 1 }, radius: 2 });
        expect(empty.span).toEqual({ months: 0, days: 0, microseconds: 0 });
        // Filters bind the encoded values.
        const found = yield* db.select({ id: kinds.id }).from(kinds).where(eq(kinds.span, span));
        expect(found).toEqual([{ id: 1 }]);
        // An interval with months has no fixed Duration.
        yield* rawQuery(`UPDATE kinds SET wait = '1 mon' WHERE id = 1`);
        const bad = yield* failure(db.select({ wait: kinds.wait }).from(kinds));
        expect(String(bad)).toContain("no fixed Duration");
      }),
    );
  });
};
