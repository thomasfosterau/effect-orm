/**
 * The named Postgres column types: what each driver returns for them, and
 * that every value round-trips through insert, select, defaults and filters.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Database, eq, SchemaObject, sql, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import * as Schema from "effect/Schema";
import { failure, type Harness, rawQuery, setup, test } from "../harness.ts";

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
        expect(row.day).toBe("2024-02-29");
        expect(row.at && DateTime.formatIso(row.at)).toBe("2024-02-29T00:00:00.000Z");
        expect(row.price && BigDecimal.format(row.price)).toBe("12345678.1234");
        expect(row.ratio).toBe(0.25);
        expect(row.raw).toBe("1.50");
        expect(row.weight).toBe(1.5);
        expect(row.rank).toBe(-32768);
        expect(row.big).toBe(9_007_199_254_740_993n);
        expect(row.code).toBe("ab€d");
        expect(row.blob).toEqual(new Uint8Array([0, 1, 254, 255]));
        expect(row.blob.constructor).toBe(Uint8Array);
        expect(row.doc).toBe("'a':1 'fat':2");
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
    if (h.name === "postgres") {
      const pgvector = SchemaObject.raw("vector", {
        create: "CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public",
        drop: "DROP EXTENSION IF EXISTS vector",
      });
      const items = Table.make("items", {
        id: Column.integer().autoIncrement(),
        embedding: Column.vector({ dimensions: 3, extension: pgvector }),
      });
      const vectors = Database.make("vectors", { items });

      test(h, "vector columns round-trip, after their extension", () =>
        Effect.gen(function* () {
          const db = yield* setup(h, vectors);
          yield* db.insert(items).values([{ embedding: [1, 2, 3] }, { embedding: [0.5, 0, -1] }]);
          const rows = yield* db
            .select({ embedding: items.embedding })
            .from(items)
            .orderBy(sql`${items.embedding} <-> ${"[1,2,3]"}`.as(Schema.Number));
          expect(rows).toEqual([{ embedding: [1, 2, 3] }, { embedding: [0.5, 0, -1] }]);
          const wrong = yield* failure(db.insert(items).values({ embedding: [1, 2] }));
          expect(wrong._tag).toBe("EncodeError");
        }),
      );
    }
  });
};
