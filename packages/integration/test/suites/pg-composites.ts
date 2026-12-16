/**
 * Composite types: declared, used as columns (written and read field by
 * field), and their fields changed in place.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { asc, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Composite } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test } from "../harness.ts";

export const postgresComposites = (h: Harness) => {
  const address = (v: 1 | 2) =>
    Composite.make(
      "address",
      v === 1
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
          postcode: null,
          verified: true,
        };
        yield* db.insert(people).values([
          {
            id: 1,
            home: { street: "1 Main St", city: "Melbourne", postcode: 3000, verified: false },
          },
          { id: 2, home: tricky, work: null },
        ]);
        const rows = yield* db
          .select({ id: people.id, home: people.home, work: people.work })
          .from(people)
          .orderBy(asc(people.id));
        expect(rows).toEqual([
          {
            id: 1,
            home: { street: "1 Main St", city: "Melbourne", postcode: 3000, verified: false },
            work: null,
          },
          { id: 2, home: tricky, work: null },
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
          postcode: 3000,
          verified: false,
          note: null,
        });
      }),
    );
  });
};
