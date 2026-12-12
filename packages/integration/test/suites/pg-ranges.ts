/**
 * Postgres range and multirange types: values round-trip as `Range`s, and
 * the range operators and functions are typed by the element type.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Postgres, Range } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test } from "../harness.ts";

export const postgresRanges = (h: Harness) => {
  const bookings = Table.make("bookings", {
    id: Column.integer().primaryKey(),
    during: Column.tstzrange(),
    nights: Column.daterange().nullable(),
    seats: Column.int4range(),
    big: Column.int8range().nullable(),
    price: Column.numrange().nullable(),
    local: Column.tsrange().nullable(),
    slots: Column.int4multirange().nullable(),
  });
  const app = Database.make("pgranges", { bookings });
  const at = (iso: string) => DateTime.makeUnsafe(iso);
  const seed = [
    {
      id: 1,
      during: Range.make(at("2024-01-01T10:00:00Z"), at("2024-01-01T12:00:00Z")),
      nights: Range.make("2024-01-01", "2024-01-03", "[]"),
      seats: Range.make(1, 5, "[]"),
      big: Range.make(1n, 9_007_199_254_740_993n),
      price: Range.make(BigDecimal.fromStringUnsafe("1.5"), null),
      local: Range.make("2024-01-01 10:00:00", "2024-01-01 11:30:00", "(]"),
      slots: [Range.make(1, 3), Range.make(5, 7)],
    },
    {
      id: 2,
      during: Range.make(at("2024-01-01T12:00:00Z"), null),
      nights: Range.empty,
      seats: Range.empty,
      big: null,
      price: null,
      local: null,
      slots: [],
    },
  ];

  describe("postgres ranges", () => {
    test(h, "range and multirange values round-trip", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(bookings).values(seed);
        const rows = yield* db.select().from(bookings).orderBy(asc(bookings.id));
        expectTypeOf(rows[0]!.seats).toEqualTypeOf<Range.Range<number>>();
        expectTypeOf(rows[0]!.during).toEqualTypeOf<Range.Range<DateTime.Utc>>();
        expectTypeOf(rows[0]!.slots).toEqualTypeOf<Range.Multirange<number> | null>();
        const [a, b] = rows;
        // Discrete ranges come back canonical: [1, 5] is [1, 6).
        expect(a!.seats).toEqual(Range.make(1, 6));
        expect(a!.nights).toEqual(Range.make("2024-01-01", "2024-01-04"));
        expect(a!.big).toEqual(Range.make(1n, 9_007_199_254_740_993n));
        expect(a!.price !== "empty" && a!.price?.lower && BigDecimal.format(a!.price.lower)).toBe(
          "1.5",
        );
        expect(a!.local).toEqual(Range.make("2024-01-01 10:00:00", "2024-01-01 11:30:00", "(]"));
        expect(a!.slots).toEqual([Range.make(1, 3), Range.make(5, 7)]);
        const during = a!.during;
        expect(during !== "empty" && during.lower && DateTime.formatIso(during.lower)).toBe(
          "2024-01-01T10:00:00.000Z",
        );
        expect(b!.seats).toBe("empty");
        expect(b!.nights).toBe("empty");
        expect(b!.during !== "empty" && b!.during.upper).toBe(null);
        expect(b!.slots).toEqual([]);
      }),
    );

    test(h, "operators and functions", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(bookings).values(seed);
        const row = yield* db
          .select({
            hasThree: Postgres.rangeContains(bookings.seats, 3),
            hasSix: Postgres.rangeContains(bookings.seats, 6),
            hasRange: Postgres.rangeContains(bookings.seats, Range.make(2, 4)),
            inside: Postgres.rangeContainedBy(2, bookings.seats),
            atTen: Postgres.rangeContains(bookings.during, at("2024-01-01T10:30:00Z")),
            overlaps: Postgres.rangeOverlaps(bookings.seats, Range.make(5, 9)),
            adjacent: Postgres.rangeAdjacent(bookings.seats, Range.make(6, 9)),
            before: Postgres.rangeBefore(bookings.seats, Range.make(10, 20)),
            after: Postgres.rangeAfter(bookings.seats, Range.make(10, 20)),
            union: Postgres.rangeUnion(bookings.seats, Range.make(6, 9)),
            intersection: Postgres.rangeIntersection(bookings.seats, Range.make(3, 9)),
            difference: Postgres.rangeDifference(bookings.seats, Range.make(4, 9)),
            lower: Postgres.rangeLower(bookings.seats),
            upper: Postgres.rangeUpper(bookings.during),
            empty: Postgres.rangeIsEmpty(bookings.seats),
            lowerInc: Postgres.rangeLowerInc(bookings.seats),
            upperInc: Postgres.rangeUpperInc(bookings.seats),
            unbounded: Postgres.rangeUpperInf(bookings.price),
            merged: Postgres.rangeMerge(bookings.slots),
            slotHas: Postgres.rangeContains(bookings.slots, 4),
            built: Postgres.range("int4range", 1, 5, "[]"),
            open: Postgres.range("daterange", "2024-01-01", null),
          })
          .from(bookings)
          .where(eq(bookings.id, 1))
          .one();
        expectTypeOf(row.lower).toEqualTypeOf<number | null>();
        expectTypeOf(row.upper).toEqualTypeOf<DateTime.Utc | null>();
        expectTypeOf(row.union).toEqualTypeOf<Range.Range<number>>();
        expectTypeOf(row.built).toEqualTypeOf<Range.Range<number>>();
        expect({ ...row, upper: row.upper && DateTime.formatIso(row.upper) }).toEqual({
          hasThree: true,
          hasSix: false,
          hasRange: true,
          inside: true,
          atTen: true,
          overlaps: true,
          adjacent: true,
          before: true,
          after: false,
          union: Range.make(1, 9),
          intersection: Range.make(3, 6),
          difference: Range.make(1, 4),
          lower: 1,
          upper: "2024-01-01T12:00:00.000Z",
          empty: false,
          lowerInc: true,
          upperInc: false,
          unbounded: true,
          merged: Range.make(1, 7),
          slotHas: false,
          built: Range.make(1, 6),
          open: Range.make("2024-01-01", null),
        });
        // In WHERE: the bookings that hold noon.
        const noon = yield* db
          .select({ id: bookings.id })
          .from(bookings)
          .where(Postgres.rangeContains(bookings.during, at("2024-01-01T12:00:00Z")));
        expect(noon).toEqual([{ id: 2 }]);
      }),
    );
  });
};
