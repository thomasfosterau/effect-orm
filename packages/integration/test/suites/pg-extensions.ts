/**
 * Every extension the server can install has a typed value: in
 * `Extensions`, or as a module's `extension` (`Postgis.extension`,
 * `Pgvector.extension`). The CI
 * images (pgvector, PostGIS) ship contrib plus their own extensions.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  Extensions,
  Hypopg,
  PgCron,
  PgDuckdb,
  PgHintPlan,
  PgPartman,
  PgSqueeze,
  Pgvector,
  Pgvectorscale,
  Postgis,
  Roaringbitmap,
  Timescaledb,
  Tin,
} from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, test } from "../harness.ts";
import * as Record from "effect/Record";

const typed: ReadonlyArray<string> = [
  ...Record.values(Extensions).map((extension) => extension.name),
  ...[
    Postgis,
    Pgvector,
    Pgvectorscale,
    Hypopg,
    PgCron,
    PgDuckdb,
    PgHintPlan,
    PgPartman,
    PgSqueeze,
    Roaringbitmap,
    Timescaledb,
    Tin,
  ].map((module) => module.extension.name),
];

export const postgresExtensions = (h: Harness) => {
  describe("extensions", () => {
    test(h, "every available extension has a typed value", () =>
      Effect.gen(function* () {
        const rows = yield* rawQuery(`SELECT name FROM pg_available_extensions ORDER BY name`);
        const missing = rows
          .map((row) => String(row.name))
          // Packagers' versioned aliases, such as postgis-3.
          .filter((name) => !/-\d+$/.test(name) && !Array.contains(typed, name));
        expect(missing).toEqual([]);
      }),
    );
  });
};
