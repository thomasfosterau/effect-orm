import * as Array from "effect/Array";
import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import { Client, Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";
import { analytics, app } from "./schema.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const columnsOf = (table: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql.unsafe<{ name: string; notnull: number }>(`PRAGMA table_info("${table}")`)
        .withoutTransform,
  );

const tableNames = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    ).withoutTransform,
).pipe(Effect.map((rows) => rows.map((row) => row.name)));

// Version 1 of a small schema, and some edits to it.
const authors1 = Table.make("authors", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});
const books1 = Table.make("books", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer()
    .named("author_id")
    .references(() => authors1.id),
  title: Column.text(),
  subtitle: Column.text().nullable(),
});
const v1 = Database.make("library", { books: books1, authors: authors1 });

const seed = Effect.fn("seed")(function* () {
  const db = yield* Client.make(v1);
  const [ada] = yield* db.insert(authors1).values({ name: "Ada" }).returning();
  assert.isDefined(ada);
  yield* db.insert(books1).values({ authorId: ada.id, title: "Notes", subtitle: "on the engine" });
});

describe("Migrator", () => {
  it.effect("creates tables in dependency order and records the state", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(v1);
        // books references authors, so authors is created first despite the declaration order.
        expect(
          plan.statements.map((statement) => Array.getUnsafe(statement.split("("), 0).trim()),
        ).toEqual([`CREATE TABLE "authors"`, `CREATE TABLE "books"`]);
        expect(yield* tableNames).toEqual(["_effect_orm_schema", "authors", "books"]);
        const again = yield* Migrator.apply(v1);
        expect(again.changes).toEqual([]);
        expect((yield* Migrator.history(v1)).length).toBe(1);
      }),
    ),
  );

  it.effect("adds nullable or defaulted columns in place", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        yield* seed();
        const v2 = Database.make("library", {
          authors: authors1,
          books: Table.make("books", {
            id: Column.integer().autoIncrement(),
            authorId: Column.integer()
              .named("author_id")
              .references(() => authors1.id),
            title: Column.text(),
            subtitle: Column.text().nullable(),
            pages: Column.integer().nullable(),
            rating: Column.integer().default(0),
          }),
        });
        const plan = yield* Migrator.apply(v2);
        expect(plan.statements).toEqual([
          `ALTER TABLE "books" ADD COLUMN "pages" INTEGER`,
          `ALTER TABLE "books" ADD COLUMN "rating" INTEGER NOT NULL DEFAULT 0`,
        ]);
        const db = yield* Client.make(v2);
        const [book] = yield* db.select().from(v2.tables.books);
        expect(plain(book)).toMatchObject({ title: "Notes", pages: null, rating: 0 });
      }),
    ),
  );

  it.effect("rebuilds a table to change a column, keeping its rows", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        yield* seed();
        const authors2 = Table.make("authors", {
          id: Column.integer().autoIncrement(),
          name: Column.text().unique(), // changed
        });
        const v2 = Database.make("library", { authors: authors2, books: books1 });
        const plan = yield* Migrator.apply(v2);
        expect(plan.changes.map((change) => change._tag)).toEqual(["AlterTable"]);
        expect(plan.statements).toContain(`ALTER TABLE "__new_authors" RENAME TO "authors"`);
        const db = yield* Client.make(v2);
        expect(yield* db.select({ name: authors2.name }).from(authors2)).toEqual([{ name: "Ada" }]);
        // The new constraint is in force.
        const dup = yield* db.insert(authors2).values({ name: "Ada" }).pipe(Effect.flip);
        expect(dup._tag).toBe("UniqueViolation");
      }),
    ),
  );

  it.effect("refuses to drop columns or tables unless allowed", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        yield* seed();
        const books2 = Table.make("books", {
          id: Column.integer().autoIncrement(),
          authorId: Column.integer()
            .named("author_id")
            .references(() => authors1.id),
          title: Column.text(),
        });
        const v2 = Database.make("library", { authors: authors1, books: books2 });
        const error = yield* Migrator.apply(v2).pipe(Effect.flip);
        expect(error._tag).toBe("DestructiveMigrationError");
        expect(error.message).toContain("drop column books.subtitle");
        expect((yield* columnsOf("books")).map((current) => current.name)).toContain("subtitle");

        yield* Migrator.apply(v2, { allowDestructive: true });
        expect((yield* columnsOf("books")).map((current) => current.name)).toEqual([
          "id",
          "author_id",
          "title",
        ]);
        const db = yield* Client.make(v2);
        expect(yield* db.select({ title: books2.title }).from(books2)).toEqual([
          { title: "Notes" },
        ]);

        const v3 = Database.make("library", { authors: authors1 });
        expect((yield* Migrator.plan(v3)).statements).toEqual([`DROP TABLE "books"`]);
        yield* Migrator.apply(v3, { allowDestructive: true });
        expect(yield* tableNames).toEqual(["_effect_orm_schema", "authors"]);
      }),
    ),
  );

  it.effect("plan is a dry run", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(v1);
        expect(plan.changes.length).toBe(2);
        expect(yield* tableNames).toEqual(["_effect_orm_schema"]);
      }),
    ),
  );

  it.effect("rolls back the schema and the state when a statement fails", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(v1);
        yield* seed();
        // A NOT NULL column with no default cannot be added to a table with rows.
        const v2 = Database.make("library", {
          authors: Table.make("authors", {
            id: Column.integer().autoIncrement(),
            name: Column.text(),
            country: Column.text(),
          }),
          books: books1,
        });
        const error = yield* Migrator.apply(v2).pipe(Effect.flip);
        expect(error._tag).toBe("SqlError");
        expect((yield* columnsOf("authors")).map((current) => current.name)).toEqual([
          "id",
          "name",
        ]);
        expect((yield* Migrator.history(v1)).length).toBe(1);
        expect((yield* Migrator.plan(v2)).changes.length).toBe(1);
      }),
    ),
  );

  it.effect("tracks each declared database separately", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const plan = yield* Migrator.apply(analytics);
        expect(plan.changes.map((change) => change._tag)).toEqual(["Create"]);
        expect((yield* Migrator.plan(app)).changes).toEqual([]);
        expect(yield* tableNames).toEqual(["_effect_orm_schema", "events", "posts", "users"]);
      }),
    ),
  );
});
