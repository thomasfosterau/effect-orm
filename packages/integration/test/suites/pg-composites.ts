/**
 * Composite types: declared, used as columns (written and read field by
 * field), and their fields changed in place; custom range types.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { asc, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Composite, Postgres, Range, Type } from "@thomasfosterau/effect-orm-pg";
import { failure, type Harness, setup, test } from "../harness.ts";

const address = (value: 1 | 2) =>
  Composite.make(
    "address",
    value === 1
      ? {
          street: Column.text(),
          city: Column.text(),
          postcode: Column.integer().nullable(),
          verified: Column.boolean(),
        }
      : {
          street: Column.text(),
          city: Column.text(),
          postcode: Column.integer().nullable(),
          verified: Column.boolean(),
          note: Column.text().nullable(),
        },
  );

export const postgresComposites = (h: Harness) => {
  describe("postgres composite types", () => {
    test(h, "composite columns round-trip, and fields change in place", () =>
      Effect.gen(function* () {
        const a1 = address(1);
        const people = Table.make("people", {
          id: Column.integer().primaryKey(),
          home: Column.compositeOf(a1),
          work: Column.compositeOf(a1).nullable(),
        });
        const plan = yield* h.migrator.plan(Database.make("pgcomposites", { people }));
        expect(plan.statements[0]).toBe(
          `CREATE TYPE "address" AS ("street" text, "city" text, "postcode" integer, "verified" boolean)`,
        );
        const db = yield* setup(h, Database.make("pgcomposites", { people }));
        const tricky = {
          street: `1 "Main", St\\ (rear)`,
          city: "",
          postcode: Option.none(),
          verified: true,
        };
        yield* db.insert(people).values([
          {
            id: 1,
            home: {
              street: "1 Main St",
              city: "Melbourne",
              postcode: Option.some(3000),
              verified: false,
            },
          },
          { id: 2, home: tricky, work: Option.none() },
        ]);
        const rows = yield* db
          .select({ id: people.id, home: people.home, work: people.work })
          .from(people)
          .orderBy(asc(people.id));
        expect(rows).toEqual([
          {
            id: 1,
            home: {
              street: "1 Main St",
              city: "Melbourne",
              postcode: Option.some(3000),
              verified: false,
            },
            work: Option.none(),
          },
          { id: 2, home: tricky, work: Option.none() },
        ]);
        // A composite value as a parameter.
        const found = yield* db
          .select({ id: people.id })
          .from(people)
          .where(eq(people.home, Composite.value(a1, tricky)));
        expect(found).toEqual([{ id: 2 }]);

        const a2 = address(2);
        const people2 = Table.make("people", {
          id: Column.integer().primaryKey(),
          home: Column.compositeOf(a2),
          work: Column.compositeOf(a2).nullable(),
        });
        const plan2 = yield* h.migrator.apply(Database.make("pgcomposites", { people: people2 }));
        expect(plan2.statements).toEqual([
          `ALTER TYPE "address" ADD ATTRIBUTE "note" text CASCADE`,
        ]);
        const [first] = yield* db
          .select({ home: people2.home })
          .from(people2)
          .where(eq(people2.id, 1));
        expect(first?.home).toEqual({
          street: "1 Main St",
          city: "Melbourne",
          postcode: Option.some(3000),
          verified: false,
          note: Option.none(),
        });

        // Dropping a field drops it from every row.
        const a3 = Composite.make("address", { street: Column.text(), city: Column.text() });
        const people3 = Table.make("people", {
          id: Column.integer().primaryKey(),
          home: Column.compositeOf(a3),
          work: Column.compositeOf(a3).nullable(),
        });
        const err = yield* failure(
          h.migrator.apply(Database.make("pgcomposites", { people: people3 })),
        );
        expect(err._tag).toBe("DestructiveMigrationError");
        expect(err.message).toMatch(/drop field postcode of composite address/);
      }),
    );

    test(h, "custom range types and their multiranges", () =>
      Effect.gen(function* () {
        const floatrange = Type.range("floatrange", "double precision", {
          subtypeDiff: "float8mi",
        });
        const readings = Table.make("readings", {
          id: Column.integer().primaryKey(),
          band: Column.rangeOf(floatrange),
          gaps: Column.multirangeOf(floatrange).nullable(),
        });
        const db = yield* setup(h, Database.make("pgranges", { readings }));
        const plan = yield* h.migrator.apply(Database.make("pgranges", { readings }));
        expect(plan.statements).toEqual([]);
        yield* db.insert(readings).values([
          { id: 1, band: Range.make(1.5, 2.5), gaps: [Range.make(0, 1), Range.make(3, 4)] },
          { id: 2, band: Range.make(10, Option.none(), "[)"), gaps: Option.none() },
          { id: 3, band: "empty", gaps: [] },
        ]);
        expect(yield* db.select().from(readings).orderBy(asc(readings.id))).toEqual([
          {
            id: 1,
            band: { lower: Option.some(1.5), upper: Option.some(2.5), bounds: "[)" },
            gaps: Option.some([
              { lower: Option.some(0), upper: Option.some(1), bounds: "[)" },
              { lower: Option.some(3), upper: Option.some(4), bounds: "[)" },
            ]),
          },
          {
            id: 2,
            band: { lower: Option.some(10), upper: Option.none(), bounds: "[)" },
            gaps: Option.none(),
          },
          { id: 3, band: "empty", gaps: Option.some([]) },
        ]);
        // The range operators take the custom type's elements and ranges.
        const hit = yield* db
          .select({ id: readings.id })
          .from(readings)
          .where(Postgres.rangeContains(readings.band, 2))
          .orderBy(asc(readings.id));
        expect(hit).toEqual([{ id: 1 }]);
        const overlapping = yield* db
          .select({ id: readings.id, lower: Postgres.rangeLower(readings.band) })
          .from(readings)
          .where(Postgres.rangeOverlaps(readings.band, Range.make(2, 20)))
          .orderBy(asc(readings.id));
        expect(overlapping).toEqual([
          { id: 1, lower: Option.some(1.5) },
          { id: 2, lower: Option.some(10) },
        ]);
      }),
    );
  });
};
