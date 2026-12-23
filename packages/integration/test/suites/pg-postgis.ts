/**
 * PostGIS on a real server, where it is installed: the extension is created
 * before the table that needs it, and points round-trip through the driver.
 * PGlite's PostGIS is covered in the pg package's own tests.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { asc, Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Postgis } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";
import * as Array from "effect/Array";

export const postgresPostgis = (h: Harness) => {
  // Installed once in `public`, which every test schema has on its search_path.
  const postgis = Postgis.extension.with({ schema: "public" });
  const places = Table.make("places", {
    id: Column.integer().autoIncrement(),
    name: Column.text(),
    at: Column.geometryPoint(4326),
  });
  const app = Database.make("geo", postgis, places);

  describe("postgis", () => {
    test(h, "stores, decodes and queries points by distance", () =>
      Effect.gen(function* () {
        const available = yield* rawQuery(
          `SELECT 1 FROM pg_available_extensions WHERE name = 'postgis'`,
        );
        // The PostGIS CI job sets REQUIRE_POSTGIS, so it can't skip silently.
        if (Array.isReadonlyArrayEmpty(available) && !process.env.REQUIRE_POSTGIS) {
          yield* Effect.logWarning("PostGIS is not installed on this server; skipping");
          return;
        }
        const db = yield* setup(h, app);
        yield* db.insert(places).values([
          { name: "Sydney", at: { x: 151.2093, y: -33.8688 } },
          { name: "Parramatta", at: { x: 151.0011, y: -33.815 } },
          { name: "Melbourne", at: { x: 144.9631, y: -37.8136 } },
        ]);
        const near = yield* db
          .select({ name: places.name, at: places.at })
          .from(places)
          .where(Postgis.dwithin(places.at, { x: 151.2093, y: -33.8688 }, 0.5))
          .orderBy(asc(places.name));
        expect(near).toEqual([
          { name: "Parramatta", at: { x: 151.0011, y: -33.815 } },
          { name: "Sydney", at: { x: 151.2093, y: -33.8688 } },
        ]);
        const far = yield* db
          .select({ d: Postgis.distance(places.at, Postgis.makePoint(151.2093, -33.8688)) })
          .from(places)
          .where(Postgis.dwithin(places.at, Postgis.makePoint(144.9631, -37.8136), 0))
          .one();
        expect(far.d).toBeGreaterThan(7);
        const made = yield* db
          .select({ p: Postgis.makePoint(1.5, 2.5) })
          .from(places)
          .limit(1)
          .one();
        expect(made.p).toEqual({ x: 1.5, y: 2.5 });
      }),
    );
  });
};
