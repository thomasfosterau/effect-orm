/**
 * Postgres constraint options: exclusion constraints, DEFERRABLE, and NOT
 * VALID constraints the migrator validates later.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Constraint, Database, eq, gte, Table } from "@thomasfosterau/effect-orm";
import { Column, Range } from "@thomasfosterau/effect-orm-pg";
import { failure, type Harness, rawQuery, rootCause, setup, test } from "../harness.ts";

const sqlState = (cause: unknown): Option.Option<string> => rootCause(cause).code;

const prices = (check?: "not valid" | "valid") =>
  Table.make("prices", { id: Column.integer().primaryKey(), amount: Column.integer() }, (table) =>
    check === undefined
      ? []
      : check === "not valid"
        ? [Constraint.check("prices_amount_check", gte(table.amount, 0)).notValid()]
        : [Constraint.check("prices_amount_check", gte(table.amount, 0))],
  );

export const postgresConstraints = (h: Harness) => {
  const slots = Table.make(
    "slots",
    {
      id: Column.integer().primaryKey(),
      during: Column.int4range(),
      cancelled: Column.boolean().default(false),
    },
    (table) => [
      Constraint.exclude("slots_no_overlap")
        .on([table.during, "&&"])
        .where(eq(table.cancelled, false)),
    ],
  );
  const parents = Table.make("parents", { id: Column.integer().primaryKey() });
  const children = Table.make(
    "children",
    {
      id: Column.integer().primaryKey(),
      parentId: Column.integer().named("parent_id"),
      pos: Column.integer(),
    },
    (table) => [
      Constraint.foreignKey({ columns: [table.parentId], foreignColumns: [parents.id] }).deferrable(
        {
          initiallyDeferred: true,
        },
      ),
      Constraint.unique("children_pos_key").on(table.pos).deferrable(),
    ],
  );
  const app = Database.make("pgconstraints", { slots, parents, children });

  describe("postgres constraint options", () => {
    test(h, "EXCLUDE: no two live slots overlap", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(slots).values([
          { id: 1, during: Range.make(1, 5) },
          { id: 2, during: Range.make(5, 9) },
          // Overlaps, but cancelled: outside the constraint's WHERE.
          { id: 3, during: Range.make(2, 4), cancelled: true },
        ]);
        const err = yield* failure(db.insert(slots).values({ id: 4, during: Range.make(3, 6) }));
        expect(sqlState(err)).toEqual(Option.some("23P01"));
      }),
    );

    test(h, "DEFERRABLE: checked at the end of the statement or at commit", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        // The child before its parent: the foreign key waits for the commit.
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(children).values({ id: 1, parentId: 10, pos: 1 });
            yield* db.insert(parents).values({ id: 10 });
          }),
        );
        yield* db.insert(children).values({ id: 2, parentId: 10, pos: 2 });
        // Shifting every position collides row by row, but not at the end.
        yield* rawQuery(`UPDATE children SET pos = pos + 1`);
        const [row] = yield* rawQuery<{ n: string | number }>(
          `SELECT count(*) AS n FROM children WHERE pos IN (2, 3)`,
        );
        expect(Number(row?.n)).toBe(2);
        const err = yield* failure(
          db.transaction(db.insert(children).values({ id: 3, parentId: 99, pos: 9 })),
        );
        expect(sqlState(err)).toEqual(Option.some("23503"));
      }),
    );

    test(h, "NOT VALID constraints, validated by a later migration", () =>
      Effect.gen(function* () {
        const v1 = prices();
        const db = yield* setup(h, Database.make("pgprices", { prices: v1 }));
        yield* db.insert(v1).values([
          { id: 1, amount: 5 },
          { id: 2, amount: -1 },
        ]);
        const plan = yield* h.migrator.apply(
          Database.make("pgprices", { prices: prices("not valid") }),
        );
        expect(plan.statements).toEqual([
          `ALTER TABLE "prices" ADD CONSTRAINT "prices_amount_check" CHECK ("amount" >= 0) NOT VALID`,
        ]);
        // New rows are checked; the old one is left alone.
        expect(sqlState(yield* failure(db.insert(v1).values({ id: 3, amount: -2 })))).toEqual(
          Option.some("23514"),
        );
        yield* rawQuery(`DELETE FROM prices WHERE amount < 0`);
        const plan2 = yield* h.migrator.apply(
          Database.make("pgprices", { prices: prices("valid") }),
        );
        expect(plan2.statements).toEqual([
          `ALTER TABLE "prices" VALIDATE CONSTRAINT "prices_amount_check"`,
        ]);
      }),
    );
  });
};
