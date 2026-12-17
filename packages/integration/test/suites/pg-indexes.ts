/**
 * Postgres index options: INCLUDE, NULLS NOT DISTINCT, per-key collations,
 * and indexes built concurrently ahead of the migration.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { Database, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Index as PgIndex } from "@thomasfosterau/effect-orm-pg";
import { failure, type Harness, rawQuery, setup, test } from "../harness.ts";

const serverVersion = rawQuery<{ v: number }>(
  `SELECT current_setting('server_version_num')::int AS v`,
).pipe(Effect.map((rows) => Number(rows[0]?.v)));

export const postgresIndexes = (h: Harness) => {
  const people = Table.make("people", {
    id: Column.integer().primaryKey(),
    email: Column.text(),
    name: Column.text(),
    team: Column.text().nullable(),
  });

  describe("postgres index options", () => {
    test(h, "INCLUDE columns, per-key collation and NULLS NOT DISTINCT", () =>
      Effect.gen(function* () {
        const byEmail = Index.make("people_email_idx", people, [people.email], {
          include: [people.name],
        });
        const byName = Index.make("people_name_c_idx", people, [
          Index.key(people.name).collate("C").desc(),
        ]);
        const app = Database.make("pgindexes", { people, byEmail, byName });
        const plan = yield* h.migrator.plan(app);
        expect(plan.statements).toContain(
          `CREATE INDEX "people_email_idx" ON "people" ("email") INCLUDE ("name")`,
        );
        expect(plan.statements).toContain(
          `CREATE INDEX "people_name_c_idx" ON "people" ("name" COLLATE "C" DESC)`,
        );
        const db = yield* setup(h, app);
        const [def] = yield* rawQuery<{ d: string }>(
          `SELECT pg_get_indexdef(to_regclass('people_email_idx')) AS d`,
        );
        expect(def?.d).toContain(`INCLUDE (name)`);
        if ((yield* serverVersion) < 150000) return;
        const oneTeamless = Index.make("people_team_key", people, [people.team], {
          unique: true,
          nullsNotDistinct: true,
        });
        yield* h.migrator.apply(
          Database.make("pgindexes", { people, byEmail, byName, oneTeamless }),
        );
        yield* db.insert(people).values({ id: 1, email: "a@x", name: "A", team: Option.none() });
        const err = yield* failure(
          db.insert(people).values({ id: 2, email: "b@x", name: "B", team: Option.none() }),
        );
        expect(err).toBeDefined();
      }),
    );

    test(h, "an index built concurrently ahead of the migration", () =>
      Effect.gen(function* () {
        const index = (concurrently: boolean) =>
          Index.make("people_name_idx", people, [people.name], { concurrently });
        const db = yield* setup(h, Database.make("pgindexes2", { people }));
        yield* db.insert(people).values({ id: 1, email: "a@x", name: "A" });
        expect(PgIndex.concurrentlySql(index(true))).toBe(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS "people_name_idx" ON "people" ("name")`,
        );
        yield* PgIndex.buildConcurrently(index(true));
        // Building it again does nothing.
        yield* PgIndex.buildConcurrently(index(true));
        const plan = yield* h.migrator.apply(
          Database.make("pgindexes2", { people, index: index(true) }),
        );
        expect(plan.statements).toEqual([
          `CREATE INDEX IF NOT EXISTS "people_name_idx" ON "people" ("name")`,
        ]);
        // Whether it is built concurrently is not a change to the index.
        const plan2 = yield* h.migrator.apply(
          Database.make("pgindexes2", { people, index: index(false) }),
        );
        expect(plan2.statements).toEqual([]);
      }),
    );
  });
};
