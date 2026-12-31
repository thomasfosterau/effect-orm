import * as Array from "effect/Array";
import * as Option from "effect/Option";
/**
 * Portable tables: core `Column` types, created and round-tripped on every
 * dialect.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { asc, Column, Database, eq, gt, Table } from "@thomasfosterau/effect-orm";
import { type Harness, setup, test } from "../harness.ts";

const events = Table.make("portable_events", {
  id: Column.integer().autoIncrement(),
  big: Column.bigint(),
  score: Column.real(),
  title: Column.text(),
  code: Column.varchar(3),
  kind: Column.literals(["a", "b"]),
  done: Column.boolean().default(false),
  at: Column.timestamp(),
  day: Column.date().nullable(),
  price: Column.numeric(10, 2).nullable(),
});
const app = Database.make("portable", { events });

export const portable = (h: Harness) => {
  describe("portable columns", () => {
    test(h, "core column types round-trip, compare and default on every dialect", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const at = DateTime.makeUnsafe("2026-01-02T03:04:05.678Z");
        // node:sqlite reads integers past 2^53 only under SafeIntegers.
        const big =
          h.dialect.name === "sqlite" && !h.safeIntegers ? 9007199254740991n : 9007199254740993n;
        const inserted = yield* db
          .insert(events)
          .values([
            {
              big,
              score: 1.5,
              title: "first",
              code: "abc",
              kind: "a",
              at,
              day: "2026-01-02",
              price: "12.50",
            },
            { big: -1n, score: -2, title: "second", code: "x", kind: "b", done: true, at },
          ])
          .returning();
        expect(inserted.map((result) => result.done)).toEqual([false, true]);
        const rows = yield* db.select().from(events).orderBy(asc(events.id));
        expect(rows).toEqual([
          {
            id: 1,
            big,
            score: 1.5,
            title: "first",
            code: "abc",
            kind: "a",
            done: false,
            at,
            day: Option.some("2026-01-02"),
            price: Option.some(h.dialect.name === "sqlite" ? "12.5" : "12.50"),
          },
          {
            id: 2,
            big: -1n,
            score: -2,
            title: "second",
            code: "x",
            kind: "b",
            done: true,
            at,
            day: Option.none(),
            price: Option.none(),
          },
        ]);
        const done = yield* db
          .select({ title: events.title })
          .from(events)
          .where(eq(events.done, true));
        expect(done).toEqual([{ title: "second" }]);
        const recent = yield* db
          .select({ title: events.title })
          .from(events)
          .where(gt(events.at, DateTime.subtract(at, { seconds: 1 })));
        expect(recent.length).toBe(2);
        const byDay = yield* db
          .select({ title: events.title })
          .from(events)
          .where(eq(events.day, "2026-01-02"));
        expect(byDay).toEqual([{ title: "first" }]);
        yield* db
          .update(events)
          .set({ done: true, at: DateTime.add(at, { days: 1 }) })
          .all();
        const updated = yield* db.select({ done: events.done, at: events.at }).from(events);
        expect(updated.every((result) => result.done)).toBe(true);
        expect(DateTime.toEpochMillis(Array.getUnsafe(updated, 0).at)).toBe(
          DateTime.toEpochMillis(at) + 86_400_000,
        );
      }),
    );

    test(h, "varchar lengths are checked when encoding", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const exit = yield* Effect.exit(
          db.insert(events).values({
            big: 1n,
            score: 1,
            title: "t",
            code: "toolong",
            kind: "a",
            at: DateTime.nowUnsafe(),
          }),
        );
        expect(exit._tag).toBe("Failure");
      }),
    );
  });
};
