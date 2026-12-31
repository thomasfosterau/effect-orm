import * as Array from "effect/Array";
import { plain } from "./plain.ts";
import { postgis } from "@electric-sql/pglite-postgis";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { asc, Client, Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Postgis } from "../src/index.ts";

const places = Table.make("places", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  at: Postgis.point(4326),
  area: Postgis.geometry("Polygon", 4326).nullable(),
});

const app = Database.make("app", Postgis.extension, places);

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer({ extensions: { postgis } })));

// Loading PostGIS into PGlite takes several seconds.
describe("PostGIS", () => {
  it.effect(
    "creates the extension first, then stores, decodes and queries points",
    () =>
      run(
        Effect.gen(function* () {
          const plan = yield* Migrator.apply(app);
          expect(plan.statements[0]).toBe(`CREATE EXTENSION IF NOT EXISTS "postgis"`);
          expect(plan.statements[1]).toMatch(/^CREATE TABLE "places"/);
          expect(plan.statements[1]).toContain(`"at" geometry(Point, 4326) NOT NULL`);

          const db = yield* Client.make(app);
          yield* db.insert(places).values([
            { name: "Sydney", at: { x: 151.2093, y: -33.8688 } },
            { name: "Parramatta", at: { x: 151.0011, y: -33.815 } },
            { name: "Melbourne", at: { x: 144.9631, y: -37.8136 } },
            {
              name: "Box",
              at: { x: 0.5, y: 0.5 },
              area: Postgis.ewkt("SRID=4326;POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"),
            },
          ]);

          const sydney = yield* db
            .select()
            .from(places)
            .where(Postgis.dwithin(places.at, { x: 151.2093, y: -33.8688 }, 0))
            .one();
          expect(sydney.at).toEqual({ x: 151.2093, y: -33.8688 });
          expect(plain(sydney.area)).toBeNull();

          const near = yield* db
            .select({
              name: places.name,
              km: Postgis.distance(places.at, Postgis.makePoint(151.2093, -33.8688)),
            })
            .from(places)
            .where(Postgis.dwithin(places.at, Postgis.makePoint(151.2093, -33.8688), 0.5))
            .orderBy(asc(places.name));
          expect(near.map((result) => result.name)).toEqual(["Parramatta", "Sydney"]);
          expect(Array.getUnsafe(near, 1).km).toBe(0);

          const box = yield* db
            .select({
              wkt: Postgis.asText(places.area),
              inside: Postgis.dwithin(places.area, places.at, 0),
            })
            .from(places)
            .where(Postgis.dwithin(places.area, Postgis.ewkt("POINT(0.25 0.25)"), 0))
            .one();
          expect(plain(box)).toEqual({ wkt: "POLYGON((0 0,1 0,1 1,0 1,0 0))", inside: true });

          const point = yield* db
            .select({ p: Postgis.makePoint(1.5, 2.5) })
            .from(places)
            .limit(1)
            .one();
          expect(point.p).toEqual({ x: 1.5, y: 2.5 });
        }),
      ),
    120_000,
  );
});
