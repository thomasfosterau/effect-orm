import { plain } from "./plain.ts";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  arrayContained,
  arrayContains,
  arrayOverlaps,
  Client,
  Database,
  eq,
  Table,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const plants = Table.make("plants", {
  id: Column.integer().primaryKey(),
  synonyms: Column.text().array().default([]),
  variants: Column.text().array().default(['say "hi"', "back\\slash"]),
  counts: Column.integer().array().nullable(),
  grid: Column.integer().array().array().nullable(),
});
const app = Database.make("app", { plants });

describe("Array columns (Postgres)", () => {
  it.effect("declares, defaults, decodes and queries arrays", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(app);
        expect(plan.statements[0]).toBe(`CREATE TABLE "plants" (
  "id" integer PRIMARY KEY,
  "synonyms" text[] NOT NULL DEFAULT '{}',
  "variants" text[] NOT NULL DEFAULT '{"say \\"hi\\"","back\\\\slash"}',
  "counts" integer[],
  "grid" integer[][]
)`);
        expect((yield* Migrator.apply(app)).changes).toEqual([]);
        const db = yield* Client.make(app);
        yield* db.insert(plants).values([
          {
            id: 1,
            synonyms: ["basil", "sweet basil"],
            counts: [1, 2, 3],
            grid: [
              [1, 2],
              [3, 4],
            ],
          },
          { id: 2 },
        ]);
        expect(plain(yield* db.select().from(plants).orderBy(plants.id))).toEqual([
          {
            id: 1,
            synonyms: ["basil", "sweet basil"],
            variants: ['say "hi"', "back\\slash"],
            counts: [1, 2, 3],
            grid: [
              [1, 2],
              [3, 4],
            ],
          },
          { id: 2, synonyms: [], variants: ['say "hi"', "back\\slash"], counts: null, grid: null },
        ]);
        const ids = (rows: ReadonlyArray<{ id: number }>) => rows.map((r) => r.id);
        expect(
          ids(
            yield* db
              .select({ id: plants.id })
              .from(plants)
              .where(arrayContains(plants.synonyms, ["basil"])),
          ),
        ).toEqual([1]);
        expect(
          ids(
            yield* db
              .select({ id: plants.id })
              .from(plants)
              .where(arrayContained(plants.synonyms, ["basil", "sweet basil", "tulsi"])),
          ),
        ).toEqual([1, 2]);
        expect(
          ids(
            yield* db
              .select({ id: plants.id })
              .from(plants)
              .where(arrayOverlaps(plants.counts, [3, 9])),
          ),
        ).toEqual([1]);
        yield* db
          .update(plants)
          .set({ synonyms: ["thai basil"] })
          .where(eq(plants.id, 2));
        expect(
          yield* db.select({ s: plants.synonyms }).from(plants).where(eq(plants.id, 2)),
        ).toEqual([{ s: ["thai basil"] }]);
      }),
    ),
  );
});

// Never called: type checked only.
export const typeTests = (db: Client.Client<typeof app>) => {
  db.insert(plants).values({ id: 1, synonyms: ["a"] });
  // @ts-expect-error elements must have the column's type
  db.insert(plants).values({ id: 1, counts: ["a"] });
  // @ts-expect-error the operand must be an array of the element type
  arrayContains(plants.synonyms, [1]);
};
