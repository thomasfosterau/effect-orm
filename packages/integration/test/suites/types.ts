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
    test("integers: zero, negatives and the 32-bit edges", (db, state) =>
      Effect.gen(function* () {
        const values = [0, 1, -1, 2_147_483_647, -2_147_483_648];
        yield* db.insert(state.samples).values(values.map((int) => ({ int })));
        const rows = yield* db
          .select({ int: state.samples.int })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows.map((row) => row.int)).toEqual(values.map(Option.some));
      }));

    test("integer columns reject fractions before they reach the database", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(state.samples).values({ int: 1.5 }));
        expect(err._tag).toBe("EncodeError");
        expect(yield* db.select().from(state.samples)).toEqual([]);
      }));

    test("reals: fractions, negatives, large and small magnitudes", (db, state) =>
      Effect.gen(function* () {
        const values = [0, 1.5, -2.25, 0.1, 1e300, 1e-300, 123456789.123];
        yield* db.insert(state.samples).values(values.map((real) => ({ real })));
        const rows = yield* db
          .select({ real: state.samples.real })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows.map((row) => row.real)).toEqual(values.map(Option.some));
      }));

    test("text: empty, long, unicode and SQL metacharacters", (db, state) =>
      Effect.gen(function* () {
        const values = [
          "",
          "x".repeat(100_000),
          "日本語 · العربية · emoji 👩‍💻",
          'it\'s "quoted" ; -- comment /* block */',
          "tab\tnewline\ncarriage\r",
          "  padded  ",
        ];
        yield* db.insert(state.samples).values(values.map((text) => ({ text })));
        const rows = yield* db
          .select({ text: state.samples.text })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows.map((row) => row.text)).toEqual(values.map(Option.some));
      }));

    test("booleans round-trip and filter", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .insert(state.samples)
          .values([{ bool: true }, { bool: false }, { bool: Option.none() }]);
        const rows = yield* db
          .select({ bool: state.samples.bool })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows.map((row) => row.bool)).toEqual([
          Option.some(true),
          Option.some(false),
          Option.none(),
        ]);
        const firstWhereResult = yield* db
          .select({ id: state.samples.id })
          .from(state.samples)
          .where(eq(state.samples.bool, true));
        expect(firstWhereResult).toEqual([{ id: 1 }]);
        const secondWhereResult = yield* db
          .select({ id: state.samples.id })
          .from(state.samples)
          .where(eq(state.samples.bool, false));
        expect(secondWhereResult).toEqual([{ id: 2 }]);
      }));

    test("timestamps keep millisecond precision, before and after the epoch", (db, state) =>
      Effect.gen(function* () {
        const values = [
          "2024-02-29T23:59:59.999Z",
          "1970-01-01T00:00:00.000Z",
          "1969-07-20T20:17:40.123Z",
          "2038-01-19T03:14:08.001Z",
        ].map((iso) => DateTime.makeUnsafe(iso));
        yield* db.insert(state.samples).values(values.map((ts) => ({ ts })));
        const rows = yield* db
          .select({ ts: state.samples.ts })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows.map((row) => Option.map(row.ts, DateTime.formatIso))).toEqual(
          values.map((value) => Option.some(DateTime.formatIso(value))),
        );
      }));

    test("timestamps compare and order chronologically", (db, state) =>
      Effect.gen(function* () {
        const firstDateTime = DateTime.makeUnsafe("2020-01-01T00:00:00Z");
        const secondDateTime = DateTime.makeUnsafe("2021-01-01T00:00:00Z");
        const thirdDateTime = DateTime.makeUnsafe("1999-01-01T00:00:00Z");
        yield* db
          .insert(state.samples)
          .values([{ ts: firstDateTime }, { ts: secondDateTime }, { ts: thirdDateTime }]);
        const rows = yield* db
          .select({ id: state.samples.id })
          .from(state.samples)
          .where(eq(state.samples.ts, secondDateTime));
        expect(rows).toEqual([{ id: 2 }]);
        const ordered = yield* db
          .select({ id: state.samples.id })
          .from(state.samples)
          .orderBy(state.samples.ts);
        expect(ordered.map((result) => result.id)).toEqual([3, 1, 2]);
      }));

    test("literal columns accept only their values", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.samples).values([{ choice: "a" }, { choice: "c" }]);
        const rows = yield* db
          .select({ choice: state.samples.choice })
          .from(state.samples)
          .orderBy(state.samples.id);
        expect(rows).toEqual([{ choice: Option.some("a") }, { choice: Option.some("c") }]);
        // @ts-expect-error not one of the literals: the encoder rejects it at run time too.
        const err = yield* failure(db.insert(state.samples).values({ choice: "z" }));
        expect(err._tag).toBe("EncodeError");
      }));

    test("a value the schema cannot decode is a DecodeError, not a bad row", (db, state) =>
      Effect.gen(function* () {
        yield* db.sql.unsafe(`INSERT INTO samples (choice) VALUES ('zzz')`);
        const err = yield* failure(db.select({ choice: state.samples.choice }).from(state.samples));
        expect(err._tag).toBe("DecodeError");
      }));

    test("every nullable column stores and reads NULL", (db, state) =>
      Effect.gen(function* () {
        const [row] = yield* db.insert(state.samples).values({}).returning();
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
          .insert(state.samples)
          .values({
            int: Option.none(),
            real: Option.none(),
            text: Option.none(),
            bool: Option.none(),
            ts: Option.none(),
            choice: Option.none(),
          })
          .returning({ id: state.samples.id });
        expect(explicit).toEqual([{ id: 2 }]);
        const nulls = yield* db
          .select({ id: state.samples.id })
          .from(state.samples)
          .where(isNull(state.samples.int));
        expect(nulls).toHaveLength(2);
      }));

    test("column defaults of every type", (db, state) =>
      Effect.gen(function* () {
        const row = Array.getUnsafe(
          yield* db.insert(state.defaults).values({ maybe: "set" }).returning(),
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

    test("round-trips nested objects, arrays, unicode and nulls", (db, state) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(state.documents)
          .values({ payload, list: [3, 2, 1] })
          .returning();
        expect(row).toEqual({
          id: 1,
          payload: Option.some(payload),
          meta: { tags: ["x"], featured: true },
          list: Option.some([3, 2, 1]),
        });
        const read = yield* db.select().from(state.documents).one();
        expect(read).toEqual(row);
      }));

    test("a nullable json column stores SQL NULL", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.documents).values({ payload: Option.none() });
        const rows = yield* db
          .select({ id: state.documents.id })
          .from(state.documents)
          .where(isNull(state.documents.payload));
        expect(rows).toEqual([{ id: 1 }]);
      }));

    test("empty arrays and objects", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.documents).values({ list: [], meta: { tags: [] } });
        const row = yield* db
          .select({ list: state.documents.list, meta: state.documents.meta })
          .from(state.documents)
          .one();
        expect(row).toEqual({ list: Option.some([]), meta: { tags: [] } });
      }));

    test("updates a json column", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.documents).values({});
        yield* db
          .update(state.documents)
          .set({ meta: { tags: ["a", "b"] } })
          .all();
        const row = yield* db.select({ meta: state.documents.meta }).from(state.documents).one();
        expect(row.meta).toEqual({ tags: ["a", "b"] });
      }));

    test("json that does not match the schema is rejected on the way in", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          // @ts-expect-error text in a list of numbers: the encoder rejects it at run time too.
          db.insert(state.documents).values({ list: ["nope"] }),
        );
        expect(err._tag).toBe("EncodeError");
      }));
  });
};
