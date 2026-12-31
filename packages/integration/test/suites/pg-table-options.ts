/**
 * Postgres table options: UNLOGGED, storage parameters, tablespaces and
 * inheritance, created and then changed by the migrator.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Constraint, Database } from "@thomasfosterau/effect-orm";
import { Column, Table } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const columns = () => ({
  id: Column.integer(),
  year: Column.integer(),
  region: Column.text(),
});

/** The `cache` table's `pg_class` row; `reloptions` is NULL when no option is set. */
const ClassRows = Schema.Array(
  Schema.Struct({
    relpersistence: Schema.String,
    reloptions: Schema.OptionFromNullOr(Schema.Array(Schema.String)),
  }),
);

const state = () =>
  rawQuery(
    `SELECT relpersistence, reloptions FROM pg_class
     WHERE oid = to_regclass('cache')`,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ClassRows)),
    Effect.map((rows) => ({
      relpersistence: rows[0]?.relpersistence,
      reloptions: Array.sort(
        Option.getOrElse(
          Option.flatMap(Array.head(rows), (row) => row.reloptions),
          (): ReadonlyArray<string> => [],
        ),
        Order.String,
      ),
    })),
  );

const cache = (value: 1 | 2) => {
  const table = Table.make("cache", { key: Column.text().primaryKey(), value: Column.text() });
  return value === 1
    ? Table.storage(Table.unlogged(table), { fillfactor: 70, autovacuum_enabled: false })
    : Table.storage(table, { fillfactor: 80 });
};

export const postgresTableOptions = (h: Harness) => {
  describe("postgres table options", () => {
    test(h, "UNLOGGED and storage parameters, created and changed", () =>
      Effect.gen(function* () {
        const v1 = cache(1);
        const plan = yield* h.migrator.plan(Database.make("pgcache", { cache: v1 }));
        expect(plan.statements[0]).toMatch(/^CREATE UNLOGGED TABLE "cache" \(/);
        expect(plan.statements[0]).toMatch(
          /\) WITH \(autovacuum_enabled = false, fillfactor = 70\)$/,
        );
        const db = yield* setup(h, Database.make("pgcache", { cache: v1 }));
        yield* db.insert(v1).values({ key: "a", value: "1" });
        expect(yield* state()).toEqual({
          relpersistence: "u",
          reloptions: ["autovacuum_enabled=false", "fillfactor=70"],
        });
        const plan2 = yield* h.migrator.apply(Database.make("pgcache", { cache: cache(2) }));
        expect(plan2.statements).toEqual([
          `ALTER TABLE "cache" SET LOGGED`,
          `ALTER TABLE "cache" SET (fillfactor = 80)`,
          `ALTER TABLE "cache" RESET (autovacuum_enabled)`,
        ]);
        expect(yield* state()).toEqual({ relpersistence: "p", reloptions: ["fillfactor=80"] });
        expect(
          (yield* h.migrator.apply(Database.make("pgcache", { cache: cache(2) }))).changes,
        ).toEqual([]);
      }),
    );

    test(h, "INHERITS: a parent reads its children's rows", () =>
      Effect.gen(function* () {
        const cities = Table.make("cities", {
          name: Column.text(),
          population: Column.integer(),
        });
        const capitals = Table.inherits(
          Table.make("capitals", {
            name: Column.text(),
            population: Column.integer(),
            country: Column.text(),
          }),
          [cities],
        );
        // Listed child first: the parent is still created before it.
        const db = yield* setup(h, Database.make("pgcities", { capitals, cities }));
        yield* db.insert(cities).values({ name: "Geelong", population: 270_000 });
        yield* db
          .insert(capitals)
          .values({ name: "Canberra", population: 470_000, country: "Australia" });
        const all = yield* db.select({ name: cities.name }).from(cities).orderBy(cities.name);
        expect(all).toEqual([{ name: "Canberra" }, { name: "Geelong" }]);
        const plan = yield* h.migrator.apply(
          Database.make("pgcities", {
            capitals: Table.inherits(
              Table.make("capitals", {
                name: Column.text(),
                population: Column.integer(),
                country: Column.text(),
              }),
              [],
            ),
            cities,
          }),
        );
        expect(plan.statements).toEqual([`ALTER TABLE "capitals" NO INHERIT "cities"`]);
        const own = yield* db.select({ name: cities.name }).from(cities);
        expect(own).toEqual([{ name: "Geelong" }]);
      }),
    );

    test(h, "PARTITION OF: range, list and default partitions", () =>
      Effect.gen(function* () {
        const sales = Table.partitionBy(
          Table.make("sales", columns(), (table) => [
            Constraint.primaryKey({ columns: [table.id, table.year] }),
          ]),
          "range",
          [(target) => target.year],
        );
        const old = Table.partitionOf(Table.make("sales_old", columns()), sales, {
          from: [Table.minValue],
          to: [2025],
        });
        const recent = (to: number) =>
          Table.partitionOf(Table.make("sales_recent", columns()), sales, {
            from: [2025],
            to: [to],
          });
        const rest = Table.partitionOf(Table.make("sales_rest", columns()), sales, "default");
        const v1 = Database.make("pgsales", { old, recent: recent(2027), rest, sales });
        const plan = yield* h.migrator.plan(v1);
        expect(plan.statements).toContain(
          `CREATE TABLE "sales_old" PARTITION OF "sales" FOR VALUES FROM (MINVALUE) TO (2025)`,
        );
        expect(plan.statements).toContain(`CREATE TABLE "sales_rest" PARTITION OF "sales" DEFAULT`);
        const db = yield* setup(h, v1);
        yield* db.insert(sales).values([
          { id: 1, year: 2020, region: "vic" },
          { id: 2, year: 2026, region: "nsw" },
          { id: 3, year: 2030, region: "qld" },
        ]);
        const recentResult = recent(2027);
        expect(yield* db.select({ id: old.id }).from(old)).toEqual([{ id: 1 }]);
        expect(yield* db.select({ id: recentResult.id }).from(recentResult)).toEqual([{ id: 2 }]);
        expect(yield* db.select({ id: rest.id }).from(rest)).toEqual([{ id: 3 }]);
        // Narrowing a bound detaches and attaches the partition again.
        const plan2 = yield* h.migrator.apply(
          Database.make("pgsales", { old, recent: recent(2028), rest, sales }),
        );
        expect(plan2.statements).toEqual([
          `ALTER TABLE "sales" DETACH PARTITION "sales_recent"`,
          `ALTER TABLE "sales" ATTACH PARTITION "sales_recent" FOR VALUES FROM (2025) TO (2028)`,
        ]);
        // A list-partitioned table, sub-partitioned.
        const byRegion = Table.partitionBy(Table.make("by_region", columns()), "list", [
          (target) => target.region,
        ]);
        const east = Table.partitionOf(Table.make("by_region_east", columns()), byRegion, {
          in: ["nsw", "vic"],
        });
        const plan3 = yield* h.migrator.plan(Database.make("pgregions", { byRegion, east }));
        expect(plan3.statements).toContain(
          `CREATE TABLE "by_region_east" PARTITION OF "by_region" FOR VALUES IN ('nsw', 'vic')`,
        );
      }),
    );
  });
};
