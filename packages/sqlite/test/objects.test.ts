import { plain } from "./plain.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import {
  Client,
  Database,
  eq,
  Index,
  isNull,
  SchemaObject,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator, Trigger } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const schemaObjects = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql.unsafe<{ type: string; name: string }>(
      `SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != '_effect_orm_schema' ORDER BY type, name`,
    ).withoutTransform,
).pipe(Effect.map((rows) => rows.map((row) => `${row.type}:${row.name}`)));

const authors = Table.make("authors", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});

const bookColumns = () => ({
  id: Column.integer().autoIncrement(),
  authorId: Column.integer()
    .named("author_id")
    .references(() => authors.id),
  title: Column.text(),
  status: Column.literals(["draft", "published"]).default("draft"),
  updatedAt: Column.integer().named("updated_at").nullable(),
});
const booksV1 = Table.make("books", bookColumns());

/** The books table, optionally with a UNIQUE column (which forces a rebuild). */
const booksV2 = Table.make("books", {
  ...bookColumns(),
  isbn: Column.text().nullable().unique(),
});
const makeBooks = (withIsbn: boolean): typeof booksV1 | typeof booksV2 =>
  withIsbn ? booksV2 : booksV1;

const declare = (
  books: ReturnType<typeof makeBooks>,
  options?: { viewStatus?: "draft" | "published" },
) => {
  const published = View.make("published_books", (queryBuilders) =>
    queryBuilders
      .select({ id: books.id, title: books.title, author: authors.name })
      .from(books)
      .innerJoin(authors, eq(books.authorId, authors.id))
      .where(eq(books.status, options?.viewStatus ?? "published")),
  );
  const byAuthor = Index.make("books_author_idx", books, [books.authorId]);
  const drafts = Index.make("books_drafts_idx", books, [books.title], {
    where: isNull(books.updatedAt),
  });
  const touch = Trigger.make("books_touch", {
    table: books,
    timing: "AFTER",
    event: { update: [books.title] },
    body: `UPDATE books SET updated_at = 42 WHERE id = NEW.id`,
  });
  const audit = SchemaObject.raw("audit_log", {
    create: `CREATE TABLE audit_log (message TEXT NOT NULL)`,
    drop: `DROP TABLE IF EXISTS audit_log`,
  });
  return {
    published,
    database: Database.make("library", {
      authors,
      books,
      published,
      byAuthor,
      drafts,
      touch,
      audit,
    }),
  };
};

describe("schema objects", () => {
  it.effect("creates views, indexes, triggers and raw objects after what they depend on", () =>
    run(
      Effect.gen(function* () {
        const { database, published } = declare(makeBooks(false));
        const plan = yield* Migrator.apply(database);
        expect(
          plan.statements.map((statement) => statement.split(/[\s(]/).slice(0, 3).join(" ")),
        ).toEqual([
          `CREATE TABLE "authors"`,
          `CREATE TABLE "books"`,
          `CREATE VIEW "published_books"`,
          `CREATE INDEX "books_author_idx"`,
          `CREATE INDEX "books_drafts_idx"`,
          `CREATE TRIGGER "books_touch"`,
          "CREATE TABLE audit_log",
        ]);
        expect(plan.statements).toContain(
          `CREATE INDEX "books_drafts_idx" ON "books" ("title") WHERE "updated_at" IS NULL`,
        );
        expect(yield* schemaObjects).toEqual([
          "index:books_author_idx",
          "index:books_drafts_idx",
          "table:audit_log",
          "table:authors",
          "table:books",
          "trigger:books_touch",
          "view:published_books",
        ]);

        // Views are typed and selectable; triggers fire.
        const db = yield* Client.make(database);
        const [ada] = yield* db.insert(authors).values({ name: "Ada" }).returning();
        assert.isDefined(ada);
        yield* db.insert(makeBooks(false)).values([
          { authorId: ada.id, title: "Notes", status: "published" },
          { authorId: ada.id, title: "Draft" },
        ]);
        const rows = yield* db.select().from(published);
        expectTypeOf(rows).toEqualTypeOf<
          ReadonlyArray<{ readonly id: number; readonly title: string; readonly author: string }>
        >();
        expect(rows).toEqual([{ id: 1, title: "Notes", author: "Ada" }]);
        yield* db
          .update(makeBooks(false))
          .set({ title: "Notes, revised" })
          .where(eq(makeBooks(false).id, 1));
        const [touched] = yield* db
          .select({ at: makeBooks(false).updatedAt })
          .from(makeBooks(false));
        expect(plain(touched)).toEqual({ at: 42 });
      }),
    ),
  );

  it.effect(
    "recreates dependents around a table rebuild, and keeps them for in-place changes",
    () =>
      run(
        Effect.gen(function* () {
          yield* Migrator.apply(declare(makeBooks(false)).database);
          const db = yield* Client.make(declare(makeBooks(false)).database);
          const [ada] = yield* db.insert(authors).values({ name: "Ada" }).returning();
          assert.isDefined(ada);
          yield* db
            .insert(makeBooks(false))
            .values({ authorId: ada.id, title: "Notes", status: "published" });

          // A UNIQUE column cannot be added in place: books is rebuilt.
          const v2 = declare(makeBooks(true));
          const plan = yield* Migrator.apply(v2.database);
          expect(Array.sort(plan.recreated, Order.String)).toEqual([
            "index:books_author_idx",
            "index:books_drafts_idx",
            "trigger:books_touch",
            "view:published_books",
          ]);
          expect(plan.statements[0]).toBe(`DROP TRIGGER IF EXISTS "books_touch"`);
          expect(plan.statements.at(-1)).toMatch(/^CREATE TRIGGER "books_touch"/);
          const db2 = yield* Client.make(v2.database);
          expect(yield* db2.select().from(v2.published)).toEqual([
            { id: 1, title: "Notes", author: "Ada" },
          ]);
          expect((yield* schemaObjects).length).toBe(7);

          // Changing only the view replaces only the view.
          const v3 = declare(makeBooks(true), { viewStatus: "draft" });
          const plan3 = yield* Migrator.apply(v3.database);
          expect(plan3.changes.map((change) => change._tag)).toEqual(["Replace"]);
          expect(plan3.statements).toEqual([
            `DROP VIEW IF EXISTS "published_books"`,
            expect.stringMatching(
              /^CREATE VIEW "published_books" AS SELECT .* WHERE "books"."status" = 'draft'$/,
            ),
          ]);
        }),
      ),
  );

  it.effect("drops objects that are no longer declared, without needing allowDestructive", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(declare(makeBooks(false)).database);
        const books = makeBooks(false);
        const plan = yield* Migrator.apply(Database.make("library", { authors, books }));
        expect(plan.destructive).toBe(false);
        expect(plan.statements).toEqual([
          "DROP TABLE IF EXISTS audit_log",
          `DROP TRIGGER IF EXISTS "books_touch"`,
          `DROP INDEX IF EXISTS "books_drafts_idx"`,
          `DROP INDEX IF EXISTS "books_author_idx"`,
          `DROP VIEW IF EXISTS "published_books"`,
        ]);
        expect(yield* schemaObjects).toEqual(["table:authors", "table:books"]);
      }),
    ),
  );
});
