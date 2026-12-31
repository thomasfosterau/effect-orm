import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const users1 = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});
const users2 = Table.make("users", {
  id: Column.integer().autoIncrement(),
  firstName: Column.text().named("first_name"),
  lastName: Column.text().named("last_name"),
});

const v1 = Database.make("app", { users: users1 });

/** Split each name in two: the step a column split needs. */
const app = Database.add(v1, { users: users2 }, (from, to) =>
  Effect.gen(function* () {
    const rows = yield* from.select().from(users1);
    yield* Effect.forEach(
      rows,
      (row) => {
        const [first = "", ...rest] = row.name.split(" ");
        return to
          .update(users2)
          .set({ firstName: first, lastName: rest.join(" ") })
          .where(eq(users2.id, row.id));
      },
      { concurrency: 1, discard: true },
    );
  }),
);

class SplitError extends Data.TaggedError("SplitError")<{ readonly fullName: string }> {}

const failing = Database.add(v1, { users: users2 }, (from) =>
  Effect.flatMap(from.select().from(users1), (rows) =>
    Effect.fail(new SplitError({ fullName: rows[0]?.name ?? "" })),
  ),
);

const columnsOf = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql
    .unsafe<{ name: string; notnull: number }>(`PRAGMA table_info("users")`)
    .withoutTransform.pipe(
      Effect.map((rows) => rows.map((row) => `${row.name}${row.notnull ? " not null" : ""}`)),
    ),
);

describe("Database.add: version steps", () => {
  it.effect(
    "runs a step once, between the DDL that adds the new columns and the DDL that finishes them",
    () =>
      run(
        Effect.gen(function* () {
          yield* Migrator.apply(v1);
          const db1 = yield* Client.make(v1);
          yield* db1
            .insert(users1)
            .values([{ name: "Ada Lovelace" }, { name: "Alan Mathison Turing" }]);

          const plan = yield* Migrator.plan(app);
          expect(plan.steps).toHaveLength(1);
          expect(Array.getUnsafe(plan.steps, 0).step).toBe(1);
          expect(Array.getUnsafe(plan.steps, 0).expand).toEqual([
            `ALTER TABLE "users" ADD COLUMN "first_name" TEXT`,
            `ALTER TABLE "users" ADD COLUMN "last_name" TEXT`,
          ]);
          expect(plan.destructive).toBe(true);

          const applied = yield* Migrator.apply(app, { allowDestructive: true });
          expect(applied.steps.map((step) => step.step)).toEqual([1]);
          expect(yield* columnsOf).toEqual(["id", "first_name not null", "last_name not null"]);
          const db2 = yield* Client.make(app);
          expect(yield* db2.select().from(users2).orderBy(users2.id)).toEqual([
            { id: 1, firstName: "Ada", lastName: "Lovelace" },
            { id: 2, firstName: "Alan", lastName: "Mathison Turing" },
          ]);

          // Recorded: the step never runs again.
          const again = yield* Migrator.apply(app);
          expect(again.steps).toEqual([]);
          expect(again.changes).toEqual([]);
        }),
      ),
  );

  it.effect("replays the chain on a new database", () =>
    run(
      Effect.gen(function* () {
        const applied = yield* Migrator.apply(app, { allowDestructive: true });
        expect(applied.statements[0]).toMatch(/^CREATE TABLE "users"/);
        expect(applied.steps.map((step) => step.step)).toEqual([1]);
        expect(yield* columnsOf).toEqual(["id", "first_name not null", "last_name not null"]);
        expect((yield* Migrator.plan(app)).statements).toEqual([]);
      }),
    ),
  );

  it.effect("rolls the whole migration back when a step fails, with the step's error", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        const db1 = yield* Client.make(v1);
        yield* db1.insert(users1).values({ name: "Grace Hopper" });
        const error = yield* Effect.flip(Migrator.apply(failing, { allowDestructive: true }));
        expect(error).toEqual(new SplitError({ fullName: "Grace Hopper" }));
        expect(yield* columnsOf).toEqual(["id", "name not null"]);
        expect((yield* Migrator.plan(failing)).steps).toHaveLength(1);
      }),
    ),
  );

  it.effect("refuses state that matches no version of the chain", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(
          Database.make("app", { other: Table.make("other", { id: Column.integer() }) }),
        );
        const error = yield* Effect.flip(Migrator.plan(app));
        expect(error._tag).toBe("ChainStateError");
      }),
    ),
  );
});
