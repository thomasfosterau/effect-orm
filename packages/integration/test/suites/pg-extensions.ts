/**
 * Every extension the server can install has a typed value: in
 * `Extensions`, or as a module's `extension` (`Postgis.extension`,
 * `Pgvector.extension`). The CI
 * images (pgvector, PostGIS) ship contrib plus their own extensions.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Extensions, Pgvector, Postgis } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, test } from "../harness.ts";

const typed = new Set<string>([
  ...Object.values(Extensions).map((extension) => extension.name),
  Postgis.extension.name,
  Pgvector.extension.name,
]);

export const postgresExtensions = (h: Harness) => {
  describe("extensions", () => {
    test(h, "every available extension has a typed value", () =>
      Effect.gen(function* () {
        const rows = yield* rawQuery(`SELECT name FROM pg_available_extensions ORDER BY name`);
        const missing = rows
          .map((row) => String(row.name))
          // Packagers' versioned aliases, such as postgis-3.
          .filter((name) => !/-\d+$/.test(name) && !typed.has(name));
        expect(missing).toEqual([]);
      }),
    );
  });
};
