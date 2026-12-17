import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

describe("Generated columns (SQLite)", () => {
  it.effect("creates stored and virtual columns, and rebuilds a table to add one", () =>
    run(
      Effect.gen(function* () {
        const items1 = Table.make("items", {
          id: Column.integer().primaryKey(),
          price: Column.integer(),
          qty: Column.integer(),
        });
        yield* Migrator.apply(Database.make("app", { items: items1 }));
        const db1 = yield* Client.make(Database.make("app", { items: items1 }));
        yield* db1.insert(items1).values({ id: 1, price: 3, qty: 4 });

        const items2 = Table.make("items", {
          id: Column.integer().primaryKey(),
          price: Column.integer(),
          qty: Column.integer(),
          total: Column.integer().generatedAlwaysAs(`"price" * "qty"`),
          label: Column.text().generatedAlwaysAs(`'#' || "id"`, { mode: "virtual" }),
        });
        const app = Database.make("app", { items: items2 });
        const plan = yield* Migrator.apply(app);
        expect(plan.statements[0]).toContain(
          `"total" INTEGER GENERATED ALWAYS AS ("price" * "qty") STORED NOT NULL`,
        );
        expect(plan.statements[0]).toContain(
          `"label" TEXT GENERATED ALWAYS AS ('#' || "id") VIRTUAL NOT NULL`,
        );
        expect((yield* Migrator.apply(app)).changes).toEqual([]);
        const db = yield* Client.make(app);
        yield* db.insert(items2).values({ id: 2, price: 5, qty: 2 });
        expect(yield* db.select().from(items2).orderBy(items2.id)).toEqual([
          { id: 1, price: 3, qty: 4, total: 12, label: "#1" },
          { id: 2, price: 5, qty: 2, total: 10, label: "#2" },
        ]);
      }),
    ),
  );
});
