import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Column as Core,
  Database,
  eq,
  type Expr,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import * as Record from "effect/Record";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const docs = Table.make("docs", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  // A thunk, to use the table's own columns.
  search: Core.custom("tsvector", Schema.String).generatedAlwaysAs(
    (): Expr.Expr<unknown, string> => sql`to_tsvector('english', ${docs.title})`,
  ),
  slug: Column.text().generatedAlwaysAs(`lower("title")`),
});

const titles = View.make("doc_titles", (queryBuilders) =>
  queryBuilders.select({ id: docs.id, slug: docs.slug }).from(docs),
);

describe("Generated columns (Postgres)", () => {
  it.effect("creates them, computes them, and leaves them out of inserts and updates", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("app", { docs, titles });
        const plan = yield* Migrator.apply(app);
        expect(plan.statements[0]).toBe(`CREATE TABLE "docs" (
  "id" integer PRIMARY KEY,
  "title" text NOT NULL,
  "search" tsvector GENERATED ALWAYS AS (to_tsvector('english', "title")) STORED NOT NULL,
  "slug" text GENERATED ALWAYS AS (lower("title")) STORED NOT NULL
)`);
        expect((yield* Migrator.apply(app)).changes).toEqual([]);
        const db = yield* Client.make(app);
        const [row] = yield* db.insert(docs).values({ id: 1, title: "Hello World" }).returning();
        expect(row).toEqual({
          id: 1,
          title: "Hello World",
          search: "'hello':1 'world':2",
          slug: "hello world",
        });
        yield* db.update(docs).set({ title: "Bye" }).where(eq(docs.id, 1));
        expect(yield* db.select({ slug: titles.slug }).from(titles)).toEqual([{ slug: "bye" }]);
        expect(Record.keys(Table.insertSchema(docs).fields)).toEqual(["id", "title"]);
        expect(Record.keys(Table.updateSchema(docs).fields)).toEqual(["id", "title"]);
      }),
    ),
  );

  it.effect(
    "recomputes a column whose expression changes, and keeps values when it stops being generated",
    () =>
      run(
        Effect.gen(function* () {
          yield* Migrator.apply(Database.make("app", { docs, titles }));
          const db = yield* Client.make(Database.make("app", { docs }));
          yield* db.insert(docs).values({ id: 1, title: "Hello" });

          const docs2 = Table.make("docs", {
            id: Column.integer().primaryKey(),
            title: Column.text(),
            search: Core.custom("tsvector", Schema.String),
            slug: Column.text().generatedAlwaysAs(`upper("title")`),
          });
          const titles2 = View.make("doc_titles", (queryBuilders) =>
            queryBuilders.select({ id: docs2.id, slug: docs2.slug }).from(docs2),
          );
          const plan = yield* Migrator.apply(
            Database.make("app", { docs: docs2, titles: titles2 }),
          );
          expect(plan.statements.map((statement) => statement.split(" AS ")[0])).toEqual([
            `DROP VIEW IF EXISTS "doc_titles"`,
            `ALTER TABLE "docs" ALTER COLUMN "search" DROP EXPRESSION`,
            `ALTER TABLE "docs" DROP COLUMN "slug"`,
            `ALTER TABLE "docs" ADD COLUMN "slug" text GENERATED ALWAYS`,
            `CREATE VIEW "doc_titles"`,
          ]);
          const db2 = yield* Client.make(Database.make("app", { docs: docs2 }));
          expect(yield* db2.select({ search: docs2.search, slug: docs2.slug }).from(docs2)).toEqual(
            [{ search: "'hello':1", slug: "HELLO" }],
          );
          // `search` is an ordinary column now.
          yield* db2.update(docs2).set({ search: "x" }).where(eq(docs2.id, 1));
        }),
      ),
  );
});

// Never called: type checked only.
export const typeTests = (db: Client.Client<Database.Database<"app", { docs: typeof docs }>>) => {
  db.insert(docs).values({ id: 1, title: "t" });
  // @ts-expect-error generated columns cannot be inserted
  db.insert(docs).values({ id: 1, title: "t", slug: "x" });
  // @ts-expect-error generated columns cannot be updated
  db.update(docs).set({ slug: "x" });
};
