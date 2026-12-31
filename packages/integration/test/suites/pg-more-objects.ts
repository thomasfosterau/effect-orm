/**
 * More Postgres objects: extended statistics, publications and event
 * triggers. Publications and event triggers are named database-wide, so
 * their names are random and they are dropped at the end.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Database, gt, Table } from "@thomasfosterau/effect-orm";
import {
  Column,
  EventTrigger,
  Function,
  Publication,
  Statistics,
} from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";

const serverVersion = rawQuery<{ v: number }>(
  `SELECT current_setting('server_version_num')::int AS v`,
).pipe(Effect.map((rows) => Number(rows[0]?.v)));

const suffix = () => Math.random().toString(36).slice(2, 10);

export const postgresMoreObjects = (h: Harness) => {
  const addresses = Table.make("addresses", {
    id: Column.integer().primaryKey(),
    city: Column.text(),
    zip: Column.text(),
    total: Column.integer(),
  });

  describe("more postgres objects", () => {
    test(h, "CREATE STATISTICS, with its target changed in place", () =>
      Effect.gen(function* () {
        const columns = [addresses.city, addresses.zip];
        const kinds = ["ndistinct", "dependencies"] as const;
        const stats = (target?: number) =>
          target === undefined
            ? Statistics.make("addresses_city_zip", addresses, columns, { kinds })
            : Statistics.make("addresses_city_zip", addresses, columns, { kinds, target });
        const plan = yield* h.migrator.plan(
          Database.make("pgstats", { addresses, stats: stats() }),
        );
        expect(plan.statements).toContain(
          `CREATE STATISTICS "addresses_city_zip" (dependencies, ndistinct) ON "city", "zip" FROM "addresses"`,
        );
        yield* setup(h, Database.make("pgstats", { addresses, stats: stats() }));
        yield* rawQuery(`ANALYZE addresses`);
        const plan2 = yield* h.migrator.apply(
          Database.make("pgstats", { addresses, stats: stats(500) }),
        );
        expect(plan2.statements).toEqual([
          `ALTER STATISTICS "addresses_city_zip" SET STATISTICS 500`,
        ]);
        const [row] = yield* rawQuery<{ target: Option.Option<number> }>(
          `SELECT stxstattarget AS target FROM pg_statistic_ext WHERE stxname = 'addresses_city_zip'`,
        );
        expect(Number(row?.target)).toBe(500);
      }),
    );

    test(h, "CREATE PUBLICATION, its tables and actions changed in place", () =>
      Effect.gen(function* () {
        const name = `pub_${suffix()}`;
        const filtered = (yield* serverVersion) >= 150000;
        const pub = (value: 1 | 2) =>
          value === 1
            ? Publication.make(name, { tables: [addresses] })
            : Publication.make(name, {
                tables: [
                  filtered
                    ? Publication.table(addresses, {
                        columns: [addresses.id, addresses.total],
                        where: (table) => gt(table.total, 0),
                      })
                    : addresses,
                ],
                publish: ["insert", "update"],
              });
        yield* setup(h, Database.make("pgpubs", { addresses, pub: pub(1) }));
        const plan = yield* h.migrator.apply(Database.make("pgpubs", { addresses, pub: pub(2) }));
        expect(plan.statements).toContain(
          `ALTER PUBLICATION "${name}" SET (publish = 'insert, update', publish_via_partition_root = false)`,
        );
        // Column lists and row filters need Postgres 15.
        expect(
          plan.statements.includes(
            `ALTER PUBLICATION "${name}" SET TABLE "addresses" ("id", "total") WHERE ("addresses"."total" > 0)`,
          ),
        ).toBe(filtered);
        const [row] = yield* rawQuery<{ ins: boolean; del: boolean }>(
          `SELECT pubinsert AS ins, pubdelete AS del FROM pg_publication WHERE pubname = '${name}'`,
        );
        expect(row).toEqual({ ins: true, del: false });
        yield* rawQuery(`DROP PUBLICATION "${name}"`);
      }),
    );

    test(h, "CREATE EVENT TRIGGER, enabled and disabled in place", () =>
      Effect.gen(function* () {
        const name = `evt_${suffix()}`;
        const notice = Function.make(`${name}_fn`, {
          returns: "event_trigger",
          body: `BEGIN RAISE NOTICE 'conversion: %', tg_tag; END`,
        });
        const trigger = (enabled: boolean) =>
          EventTrigger.make(name, {
            on: "ddl_command_end",
            execute: notice,
            tags: ["CREATE CONVERSION"],
            enabled,
          });
        const plan = yield* h.migrator.plan(Database.make("pgevents", { trigger: trigger(false) }));
        expect(plan.statements.slice(-2)).toEqual([
          `CREATE EVENT TRIGGER "${name}" ON ddl_command_end WHEN TAG IN ('CREATE CONVERSION') EXECUTE FUNCTION "${name}_fn"()`,
          `ALTER EVENT TRIGGER "${name}" DISABLE`,
        ]);
        yield* setup(h, Database.make("pgevents", { trigger: trigger(false) }));
        const state = () =>
          rawQuery<{ enabled: string }>(
            `SELECT evtenabled AS enabled FROM pg_event_trigger WHERE evtname = '${name}'`,
          ).pipe(Effect.map((rows) => rows[0]?.enabled));
        expect(yield* state()).toBe("D");
        const plan2 = yield* h.migrator.apply(
          Database.make("pgevents", { trigger: trigger(true) }),
        );
        expect(plan2.statements).toEqual([`ALTER EVENT TRIGGER "${name}" ENABLE`]);
        expect(yield* state()).toBe("O");
        yield* rawQuery(`DROP EVENT TRIGGER "${name}"`);
      }),
    );
  });
};
