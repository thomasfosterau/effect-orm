/**
 * Postgres range and multirange types: values round-trip as `Range`s, and
 * the range operators and functions are typed by the element type.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as BigDecimal from "effect/BigDecimal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Postgres, Range } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test } from "../harness.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);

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
  const seed = [
    {
      id: 1,
      during: Range.make(at("2024-01-01T10:00:00Z"), at("2024-01-01T12:00:00Z")),
      nights: Range.make("2024-01-01", "2024-01-03", "[]"),
      seats: Range.make(1, 5, "[]"),
      big: Range.make(1n, 9_007_199_254_740_993n),
      price: Range.make(BigDecimal.fromStringUnsafe("1.5"), Option.none()),
      local: Range.make("2024-01-01 10:00:00", "2024-01-01 11:30:00", "(]"),
      slots: [Range.make(1, 3), Range.make(5, 7)],
    },
    {
      id: 2,
      during: Range.make(at("2024-01-01T12:00:00Z"), Option.none()),
      nights: Range.empty,
      seats: Range.empty,
      big: Option.none(),
      price: Option.none(),
      local: Option.none(),
      slots: [],
    },
  ];

  describe("postgres ranges", () => {
    test(h, "range and multirange values round-trip", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(bookings).values(seed);
        const rows = yield* db.select().from(bookings).orderBy(asc(bookings.id));
        expectTypeOf(Array.getUnsafe(rows, 0).seats).toEqualTypeOf<Range.Range<number>>();
        expectTypeOf(Array.getUnsafe(rows, 0).during).toEqualTypeOf<Range.Range<DateTime.Utc>>();
        expectTypeOf(Array.getUnsafe(rows, 0).slots).toEqualTypeOf<
          Option.Option<Range.Multirange<number>>
        >();
        const [first, second] = rows;
        assert.isDefined(first);
        assert.isDefined(second);
        // Discrete ranges come back canonical: [1, 5] is [1, 6).
        expect(first.seats).toEqual(Range.make(1, 6));
        expect(first.nights).toEqual(Option.some(Range.make("2024-01-01", "2024-01-04")));
        expect(first.big).toEqual(Option.some(Range.make(1n, 9_007_199_254_740_993n)));
        const price = yield* Effect.fromOption(first.price);
        assert(price !== "empty");
        expect(Option.map(price.lower, BigDecimal.format)).toEqual(Option.some("1.5"));
        expect(first.local).toEqual(
          Option.some(Range.make("2024-01-01 10:00:00", "2024-01-01 11:30:00", "(]")),
        );
        expect(first.slots).toEqual(Option.some([Range.make(1, 3), Range.make(5, 7)]));
        const during = first.during;
        assert(during !== "empty");
        expect(Option.map(during.lower, DateTime.formatIso)).toEqual(
          Option.some("2024-01-01T10:00:00.000Z"),
        );
        expect(second.seats).toBe("empty");
        expect(second.nights).toEqual(Option.some("empty"));
        const open = second.during;
        assert(open !== "empty");
        expect(open.upper).toEqual(Option.none());
        expect(second.slots).toEqual(Option.some([]));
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
            open: Postgres.range("daterange", "2024-01-01", Option.none()),
          })
          .from(bookings)
          .where(eq(bookings.id, 1))
          .one();
        expectTypeOf(row.lower).toEqualTypeOf<Option.Option<number>>();
        expectTypeOf(row.upper).toEqualTypeOf<Option.Option<DateTime.Utc>>();
        expectTypeOf(row.union).toEqualTypeOf<Range.Range<number>>();
        expectTypeOf(row.built).toEqualTypeOf<Range.Range<number>>();
        expect({ ...row, upper: Option.map(row.upper, DateTime.formatIso) }).toEqual({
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
          lower: Option.some(1),
          upper: Option.some("2024-01-01T12:00:00.000Z"),
          empty: false,
          lowerInc: true,
          upperInc: false,
          unbounded: Option.some(true),
          merged: Option.some(Range.make(1, 7)),
          slotHas: Option.some(false),
          built: Range.make(1, 6),
          open: Range.make("2024-01-01", Option.none()),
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
