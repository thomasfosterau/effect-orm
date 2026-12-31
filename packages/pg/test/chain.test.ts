import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Constraint, Database, gte, sql, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const users1 = Table.make("users", {
  id: Column.integer().autoIncrement().primaryKey(),
  name: Column.text(),
});
const users2 = Table.make(
  "users",
  {
    id: Column.integer().autoIncrement().primaryKey(),
    firstName: Column.text().named("first_name"),
    lastName: Column.text().named("last_name"),
    logins: Column.integer().default(0),
  },
  (table) => [Constraint.check("users_logins_check", gte(table.logins, 0))],
);
const settings = Table.make("settings", {
  key: Column.text().primaryKey(),
  value: Column.text(),
});
const users3 = users2;

const v1 = Database.make("app", { users: users1 });
const v2 = Database.add(v1, { users: users2 }, (_, to) =>
  to
    .update(users2)
    .set({
      firstName: sql`split_part(${users1.name}, ' ', 1)`.as(Schema.String),
      lastName: sql`substr(${users1.name}, length(split_part(${users1.name}, ' ', 1)) + 2)`.as(
        Schema.String,
      ),
    })
    .all(),
);
// A seed: the step inserts into a table its own version adds.
const app = Database.add(v2, { users: users3, settings }, (_, to) =>
  to.insert(settings).values({ key: "moderation.threshold", value: "3" }),
);

describe("Database.add on Postgres", () => {
  it.effect("expands, runs the step and contracts, step by step", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        yield* (yield* Client.make(v1)).insert(users1).values({ name: "Ada King Lovelace" });

        const plan = yield* Migrator.plan(app);
        expect(
          plan.steps.map(({ step, expand, contract }) => ({ step, expand, contract })),
        ).toEqual([
          {
            step: 1,
            expand: [
              `ALTER TABLE "users" ADD COLUMN "first_name" text`,
              `ALTER TABLE "users" ADD COLUMN "last_name" text`,
              `ALTER TABLE "users" ADD COLUMN "logins" integer NOT NULL DEFAULT 0`,
            ],
            contract: [
              `ALTER TABLE "users" ALTER COLUMN "first_name" SET NOT NULL`,
              `ALTER TABLE "users" ALTER COLUMN "last_name" SET NOT NULL`,
              `ALTER TABLE "users" DROP COLUMN "name"`,
              `ALTER TABLE "users" ADD CONSTRAINT "users_logins_check" CHECK ("logins" >= 0)`,
            ],
          },
          {
            step: 2,
            expand: [
              `CREATE TABLE "settings" (\n  "key" text PRIMARY KEY,\n  "value" text NOT NULL\n)`,
            ],
            contract: [],
          },
        ]);

        yield* Migrator.apply(app, { allowDestructive: true });
        const db = yield* Client.make(app);
        expect(yield* db.select().from(users3)).toEqual([
          { id: 1, firstName: "Ada", lastName: "King Lovelace", logins: 0 },
        ]);
        expect(yield* db.select().from(settings)).toEqual([
          { key: "moderation.threshold", value: "3" },
        ]);
        expect(yield* Migrator.plan(app)).toMatchObject({ steps: [], statements: [] });
      }),
    ),
  );

  it.effect(
    "finds where a database migrated before its chain stands, and runs only what is left",
    () =>
      run(
        Effect.gen(function* () {
          // At version 2 already, with no steps recorded.
          yield* Migrator.apply(Database.make("app", { users: users2 }));
          const plan = yield* Migrator.plan(app);
          expect(plan.steps.map((step) => step.step)).toEqual([2]);
          yield* Migrator.apply(app);
          expect((yield* (yield* Client.make(app)).select().from(settings)).length).toBe(1);
        }),
      ),
  );
});
