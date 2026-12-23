import * as Array from "effect/Array";
/**
 * Type mapping: every column type round-trips through the driver, as
 * written, as NULL, and at its edges.
 */
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { eq, isNull } from "@thomasfosterau/effect-orm";
import { failure, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const types = (h: Harness) => {
  const { test } = fixture(h);

  describe("type mapping", () => {
    test("integers: zero, negatives and the 32-bit edges", (db, s) =>
      Effect.gen(function* () {
        const values = [0, 1, -1, 2_147_483_647, -2_147_483_648];
        yield* db.insert(s.samples).values(values.map((int) => ({ int })));
        const rows = yield* db.select({ int: s.samples.int }).from(s.samples).orderBy(s.samples.id);
        expect(rows.map((r) => r.int)).toEqual(values.map(Option.some));
      }));

    test("integer columns reject fractions before they reach the database", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(s.samples).values({ int: 1.5 }));
        expect(err._tag).toBe("EncodeError");
        expect(yield* db.select().from(s.samples)).toEqual([]);
      }));

    test("reals: fractions, negatives, large and small magnitudes", (db, s) =>
      Effect.gen(function* () {
        const values = [0, 1.5, -2.25, 0.1, 1e300, 1e-300, 123456789.123];
        yield* db.insert(s.samples).values(values.map((real) => ({ real })));
        const rows = yield* db
          .select({ real: s.samples.real })
          .from(s.samples)
          .orderBy(s.samples.id);
        expect(rows.map((r) => r.real)).toEqual(values.map(Option.some));
      }));

    test("text: empty, long, unicode and SQL metacharacters", (db, s) =>
      Effect.gen(function* () {
        const values = [
          "",
          "x".repeat(100_000),
          "日本語 · العربية · emoji 👩‍💻",
          'it\'s "quoted" ; -- comment /* block */',
          "tab\tnewline\ncarriage\r",
          "  padded  ",
        ];
        yield* db.insert(s.samples).values(values.map((text) => ({ text })));
        const rows = yield* db
          .select({ text: s.samples.text })
          .from(s.samples)
          .orderBy(s.samples.id);
        expect(rows.map((r) => r.text)).toEqual(values.map(Option.some));
      }));

    test("booleans round-trip and filter", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .insert(s.samples)
          .values([{ bool: true }, { bool: false }, { bool: Option.none() }]);
        const rows = yield* db
          .select({ bool: s.samples.bool })
          .from(s.samples)
          .orderBy(s.samples.id);
        expect(rows.map((r) => r.bool)).toEqual([
          Option.some(true),
          Option.some(false),
          Option.none(),
        ]);
        const t = yield* db
          .select({ id: s.samples.id })
          .from(s.samples)
          .where(eq(s.samples.bool, true));
        expect(t).toEqual([{ id: 1 }]);
        const f = yield* db
          .select({ id: s.samples.id })
          .from(s.samples)
          .where(eq(s.samples.bool, false));
        expect(f).toEqual([{ id: 2 }]);
      }));

    test("timestamps keep millisecond precision, before and after the epoch", (db, s) =>
      Effect.gen(function* () {
        const values = [
          "2024-02-29T23:59:59.999Z",
          "1970-01-01T00:00:00.000Z",
          "1969-07-20T20:17:40.123Z",
          "2038-01-19T03:14:08.001Z",
        ].map((iso) => DateTime.makeUnsafe(iso));
        yield* db.insert(s.samples).values(values.map((ts) => ({ ts })));
        const rows = yield* db.select({ ts: s.samples.ts }).from(s.samples).orderBy(s.samples.id);
        expect(rows.map((r) => Option.map(r.ts, DateTime.formatIso))).toEqual(
          values.map((v) => Option.some(DateTime.formatIso(v))),
        );
      }));

    test("timestamps compare and order chronologically", (db, s) =>
      Effect.gen(function* () {
        const a = DateTime.makeUnsafe("2020-01-01T00:00:00Z");
        const b = DateTime.makeUnsafe("2021-01-01T00:00:00Z");
        const c = DateTime.makeUnsafe("1999-01-01T00:00:00Z");
        yield* db.insert(s.samples).values([{ ts: a }, { ts: b }, { ts: c }]);
        const rows = yield* db
          .select({ id: s.samples.id })
          .from(s.samples)
          .where(eq(s.samples.ts, b));
        expect(rows).toEqual([{ id: 2 }]);
        const ordered = yield* db
          .select({ id: s.samples.id })
          .from(s.samples)
          .orderBy(s.samples.ts);
        expect(ordered.map((r) => r.id)).toEqual([3, 1, 2]);
      }));

    test("literal columns accept only their values", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.samples).values([{ choice: "a" }, { choice: "c" }]);
        const rows = yield* db
          .select({ choice: s.samples.choice })
          .from(s.samples)
          .orderBy(s.samples.id);
        expect(rows).toEqual([{ choice: Option.some("a") }, { choice: Option.some("c") }]);
        // @ts-expect-error not one of the literals: the encoder rejects it at run time too.
        const err = yield* failure(db.insert(s.samples).values({ choice: "z" }));
        expect(err._tag).toBe("EncodeError");
      }));

    test("a value the schema cannot decode is a DecodeError, not a bad row", (db, s) =>
      Effect.gen(function* () {
        yield* db.sql.unsafe(`INSERT INTO samples (choice) VALUES ('zzz')`);
        const err = yield* failure(db.select({ choice: s.samples.choice }).from(s.samples));
        expect(err._tag).toBe("DecodeError");
      }));

    test("every nullable column stores and reads NULL", (db, s) =>
      Effect.gen(function* () {
        const [row] = yield* db.insert(s.samples).values({}).returning();
        expect(row).toEqual({
          id: 1,
          int: Option.none(),
          real: Option.none(),
          text: Option.none(),
          bool: Option.none(),
          ts: Option.none(),
          choice: Option.none(),
        });
        const explicit = yield* db
          .insert(s.samples)
          .values({
            int: Option.none(),
            real: Option.none(),
            text: Option.none(),
            bool: Option.none(),
            ts: Option.none(),
            choice: Option.none(),
          })
          .returning({ id: s.samples.id });
        expect(explicit).toEqual([{ id: 2 }]);
        const nulls = yield* db
          .select({ id: s.samples.id })
          .from(s.samples)
          .where(isNull(s.samples.int));
        expect(nulls).toHaveLength(2);
      }));

    test("column defaults of every type", (db, s) =>
      Effect.gen(function* () {
        const row = Array.getUnsafe(
          yield* db.insert(s.defaults).values({ maybe: "set" }).returning(),
          0,
        );
        expect(row).toMatchObject({
          int: 7,
          text: "it's",
          bool: true,
          real: 1.5,
          maybe: Option.some("set"),
        });
        expect(DateTime.isDateTime(row.sqlTs)).toBe(true);
      }));
  });

  describe("json", () => {
    const payload = {
      text: "héllo \"world\" 'quoted' \\ 🚀",
      n: 1.25,
      nested: { list: [1, null, -3] },
      isFlagged: false,
    };

    test("round-trips nested objects, arrays, unicode and nulls", (db, s) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(s.documents)
          .values({ payload, list: [3, 2, 1] })
          .returning();
        expect(row).toEqual({
          id: 1,
          payload: Option.some(payload),
          meta: { tags: ["x"], featured: true },
          list: Option.some([3, 2, 1]),
        });
        const read = yield* db.select().from(s.documents).one();
        expect(read).toEqual(row);
      }));

    test("a nullable json column stores SQL NULL", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.documents).values({ payload: Option.none() });
        const rows = yield* db
          .select({ id: s.documents.id })
          .from(s.documents)
          .where(isNull(s.documents.payload));
        expect(rows).toEqual([{ id: 1 }]);
      }));

    test("empty arrays and objects", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.documents).values({ list: [], meta: { tags: [] } });
        const row = yield* db
          .select({ list: s.documents.list, meta: s.documents.meta })
          .from(s.documents)
          .one();
        expect(row).toEqual({ list: Option.some([]), meta: { tags: [] } });
      }));

    test("updates a json column", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.documents).values({});
        yield* db
          .update(s.documents)
          .set({ meta: { tags: ["a", "b"] } })
          .all();
        const row = yield* db.select({ meta: s.documents.meta }).from(s.documents).one();
        expect(row.meta).toEqual({ tags: ["a", "b"] });
      }));

    test("json that does not match the schema is rejected on the way in", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          // @ts-expect-error text in a list of numbers: the encoder rejects it at run time too.
          db.insert(s.documents).values({ list: ["nope"] }),
        );
        expect(err._tag).toBe("EncodeError");
      }));
  });
};
