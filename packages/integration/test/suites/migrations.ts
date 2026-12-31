/**
 * The migrator against a real database: creating, evolving and dropping
 * tables, columns, views, indexes and raw objects, keeping data, refusing
 * destructive changes, rolling back failures and recording history.
 *
 * Each test declares successive versions of a database and applies them in
 * turn, like a deploy would.
 */
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as EffectMigrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  Database,
  eq,
  gte,
  Index,
  Migration,
  SchemaObject,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { type Env, failure, type Harness, rawQuery, test as registerTest } from "../harness.ts";

const versionColumns = (columns: Harness["columns"]) => ({
  id: columns.integer(),
  version: columns.integer(),
  words: columns.integer().default(0),
});

export const migrations = (h: Harness) => {
  const columns = h.columns;
  const migrator = h.migrator;
  const test = <A, E>(name: string, transform: () => Effect.Effect<A, E, Env>) =>
    registerTest(h, name, transform);
  const linkColumns = () => ({
    versionId: columns.integer().named("version_id"),
    version: columns.integer(),
    url: columns.text(),
  });

  /** Names of the user tables and views, as the database reports them. */
  const relations = Effect.map(
    rawQuery<{ name: string }>(
      h.dialect.name === "sqlite"
        ? `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name`
        : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name NOT LIKE '\\_%' ORDER BY table_name`,
    ),
    (rows) => rows.map((row) => row.name),
  );

  const columnsOf = (table: string) =>
    Effect.map(
      rawQuery<{ name: string }>(
        h.dialect.name === "sqlite"
          ? `SELECT name FROM pragma_table_info('${table}') ORDER BY cid`
          : `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' ORDER BY ordinal_position`,
      ),
      (rows) => rows.map((row) => row.name),
    );

  // Version 1 of a small schema.
  const authors1 = Table.make("authors", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
  });
  const books1 = Table.make("books", {
    id: columns.integer().autoIncrement(),
    authorId: columns
      .integer()
      .named("author_id")
      .references(() => authors1.id),
    title: columns.text(),
    pages: columns.integer().nullable(),
  });
  const v1 = Database.make("lib", { authors: authors1, books: books1 });

  const seedV1 = Effect.fn("seedV1")(function* () {
    const db = yield* Client.make(v1);
    yield* db.insert(authors1).values([{ name: "Le Guin" }, { name: "Pratchett" }]);
    yield* db.insert(books1).values([
      { authorId: 1, title: "The Dispossessed", pages: 387 },
      { authorId: 2, title: "Mort", pages: Option.none() },
    ]);
  });

  describe("migrations", () => {
    test("creates tables in dependency order, then has nothing to do", () =>
      Effect.gen(function* () {
        // Declared child-first: the migrator still creates the parent first.
        const reversed = Database.make("lib", { books: books1, authors: authors1 });
        const plan = yield* migrator.apply(reversed);
        expect(plan.changes.map((ch) => ch._tag)).toEqual(["Create", "Create"]);
        expect(plan.statements[0]).toMatch(/^CREATE TABLE "authors"/);
        expect(plan.statements[1]).toMatch(/^CREATE TABLE "books"/);
        expect(yield* relations).toEqual(["authors", "books"]);
        const again = yield* migrator.apply(reversed);
        expect(again.changes).toEqual([]);
        expect(again.statements).toEqual([]);
      }));

    test("plan is a dry run", () =>
      Effect.gen(function* () {
        const plan = yield* migrator.plan(v1);
        expect(plan.statements).toHaveLength(2);
        expect(yield* relations).toEqual([]);
        expect(yield* migrator.history(v1)).toEqual([]);
      }));

    test("records every applied migration in the history", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const v2 = Database.make("lib", {
          authors: authors1,
          books: Table.make("books", {
            id: columns.integer().autoIncrement(),
            authorId: columns
              .integer()
              .named("author_id")
              .references(() => authors1.id),
            title: columns.text(),
            pages: columns.integer().nullable(),
            isbn: columns.text().nullable(),
          }),
        });
        const before = yield* Clock.currentTimeMillis;
        yield* migrator.apply(v2);
        const after = yield* Clock.currentTimeMillis;
        yield* migrator.apply(v2);
        const history = yield* migrator.history(v1);
        expect(history).toHaveLength(2);
        expect(Array.getUnsafe(history, 0).statements).toHaveLength(2);
        expect(Array.getUnsafe(history, 1).statements.join("\n")).toMatch(/isbn/);
        expect(Array.getUnsafe(history, 0).id).toBeLessThan(Array.getUnsafe(history, 1).id);
        expect(Array.getUnsafe(history, 1).appliedAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(Array.getUnsafe(history, 1).appliedAt.getTime()).toBeLessThanOrEqual(after);
      }));

    test("adds a nullable column, keeping existing rows", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer().nullable(),
          subtitle: columns.text().nullable(),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        const plan = yield* migrator.apply(v2);
        expect(plan.destructive).toBe(false);
        const db = yield* Client.make(v2);
        const rows = yield* db
          .select({ title: books.title, subtitle: books.subtitle })
          .from(books)
          .orderBy(books.id);
        expect(rows).toEqual([
          { title: "The Dispossessed", subtitle: Option.none() },
          { title: "Mort", subtitle: Option.none() },
        ]);
      }));

    test("adds a NOT NULL column with a default, filling existing rows", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer().nullable(),
          inPrint: columns.boolean().named("in_print").default(true),
          rating: columns.real().default(0),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        yield* migrator.apply(v2);
        const db = yield* Client.make(v2);
        const rows = yield* db.select({ inPrint: books.inPrint, rating: books.rating }).from(books);
        expect(rows).toEqual([
          { inPrint: true, rating: 0 },
          { inPrint: true, rating: 0 },
        ]);
      }));

    test("refuses to drop a column unless allowed, then drops it keeping the rest", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        const err = yield* failure(migrator.apply(v2));
        expect(err._tag).toBe("DestructiveMigrationError");
        expect(err.message).toMatch(/drop column books\.pages/);
        expect(yield* columnsOf("books")).toContain("pages");

        const plan = yield* migrator.apply(v2, { allowDestructive: true });
        expect(plan.destructive).toBe(true);
        expect(yield* columnsOf("books")).toEqual(["id", "author_id", "title"]);
        const db = yield* Client.make(v2);
        expect(
          yield* db
            .select({ title: books.title, author: books.authorId })
            .from(books)
            .orderBy(books.id),
        ).toEqual([
          { title: "The Dispossessed", author: 1 },
          { title: "Mort", author: 2 },
        ]);
      }));

    test("refuses to drop a table unless allowed", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const v2 = Database.make("lib", { authors: authors1 });
        const err = yield* failure(migrator.apply(v2));
        expect(err._tag).toBe("DestructiveMigrationError");
        expect(yield* relations).toEqual(["authors", "books"]);
        yield* migrator.apply(v2, { allowDestructive: true });
        expect(yield* relations).toEqual(["authors"]);
      }));

    test("drops a table after the columns and constraints that referenced it", () =>
      Effect.gen(function* () {
        const countries = Table.make("countries", { id: columns.integer().primaryKey() });
        // Dropped too, and referencing another dropped table: it goes before `countries`.
        const publishers = Table.make("publishers", {
          id: columns.integer().primaryKey(),
          countryId: columns
            .integer()
            .named("country_id")
            .references(() => countries.id),
        });
        const before = Table.make(
          "editions",
          {
            id: columns.integer().primaryKey(),
            publisherId: columns.integer().named("publisher_id"),
            authorId: columns
              .integer()
              .named("author_id")
              .nullable()
              .references(() => authors1.id),
          },
          (table) => [
            Constraint.foreignKey({
              columns: [table.publisherId],
              foreignColumns: [publishers.id],
            }),
          ],
        );
        const referencing = Database.make("lib", authors1, countries, publishers, before);
        yield* migrator.apply(referencing);
        const db = yield* Client.make(referencing);
        yield* db.insert(countries).values({ id: 1 });
        yield* db.insert(publishers).values({ id: 2, countryId: 1 });
        yield* db.insert(before).values({ id: 3, publisherId: 2 });

        const after = Table.make("editions", {
          id: columns.integer().primaryKey(),
          publisherId: columns.integer().named("publisher_id"),
        });
        const v2 = Database.make("lib", after);
        yield* migrator.apply(v2, { allowDestructive: true });
        expect(yield* relations).toEqual(["editions"]);
        expect(yield* columnsOf("editions")).toEqual(["id", "publisher_id"]);
        const client = yield* Client.make(v2);
        expect(yield* client.select().from(after)).toEqual([{ id: 3, publisherId: 2 }]);
        expect((yield* migrator.plan(v2)).statements).toEqual([]);
      }));

    test("a renamed column is a drop plus an add (destructive)", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          name: columns.text().named("name"),
          pages: columns.integer().nullable(),
        });
        const plan = yield* migrator.plan(Database.make("lib", { authors: authors1, books }));
        expect(plan.destructive).toBe(true);
      }));

    test("changes a column's type, converting the data", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.text().nullable(),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        yield* migrator.apply(v2);
        const db = yield* Client.make(v2);
        const rows = yield* db.select({ pages: books.pages }).from(books).orderBy(books.id);
        expect(rows).toEqual([{ pages: Option.some("387") }, { pages: Option.none() }]);
      }));

    test("refuses a column type that may not keep every value, unless allowed", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const db1 = yield* Client.make(v1);
        yield* db1.insert(authors1).values({ name: "007" });
        const authors = Table.make("authors", {
          id: columns.integer().autoIncrement(),
          name: columns.integer(),
        });
        const v2 = Database.make("lib", { authors, books: books1 });
        const err = yield* failure(migrator.apply(v2));
        expect(err._tag).toBe("DestructiveMigrationError");
        expect(err.message).toMatch(/change column authors\.name from text to integer/i);
        yield* migrator.apply(v2, { allowDestructive: true });
        const db = yield* Client.make(v2);
        expect(yield* db.select({ name: authors.name }).from(authors)).toEqual([{ name: 7 }]);
      }));

    test("refuses a declaration older than the database, unless reverting on purpose", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const renamed = Table.make("authors", {
          id: columns.integer().autoIncrement(),
          fullName: columns.text().named("full_name").default(""),
        });
        const index = Index.make("books_title_idx", books1, [books1.title]);
        const v2 = Database.make("lib", { authors: renamed, books: books1, index });
        const v3 = Database.make("lib", { authors: renamed, books: books1 });
        yield* migrator.apply(v2, { allowDestructive: true });

        // An old deploy starts again: nothing it would do is allowed, not even
        // with `allowDestructive`, which is about losing data.
        const err = yield* failure(migrator.apply(v1, { allowDestructive: true }));
        expect(err._tag).toBe("DatabaseAheadError");
        expect(err.message).toMatch(/add column authors\.name/);
        expect(yield* columnsOf("authors")).toEqual(["id", "full_name"]);
        expect(Option.isSome((yield* migrator.plan(v1)).revertsTo)).toBe(true);

        // Dropping the index is a new version, not an old one.
        expect(Option.isNone((yield* migrator.apply(v3)).revertsTo)).toBe(true);
        expect((yield* failure(migrator.apply(v2)))._tag).toBe("DatabaseAheadError");

        // Going back also loses the new column.
        const back = yield* failure(migrator.apply(v1, { allowRevert: true }));
        expect(back._tag).toBe("DestructiveMigrationError");
        yield* migrator.apply(v1, { allowRevert: true, allowDestructive: true });
        expect(yield* columnsOf("authors")).toEqual(expect.arrayContaining(["id", "name"]));
        expect((yield* migrator.apply(v1)).statements).toEqual([]);
      }));

    test("makes a nullable column NOT NULL when the data allows it", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const db1 = yield* Client.make(v1);
        yield* db1.insert(authors1).values({ name: "A" });
        yield* db1.insert(books1).values({ authorId: 1, title: "t", pages: 10 });
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer(),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        yield* migrator.apply(v2);
        const err = yield* failure(
          rawQuery(`INSERT INTO books (author_id, title) VALUES (1, 'x')`),
        );
        expect(err._tag).toBe("SqlError");
      }));

    test("a failing migration changes nothing: schema, data and state roll back", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1(); // Mort has no page count
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer(),
          blurb: columns.text().nullable(),
        });
        const v2 = Database.make("lib", { authors: authors1, books });
        const err = yield* failure(migrator.apply(v2));
        expect(err._tag).toBe("SqlError");
        expect(yield* columnsOf("books")).toEqual(["id", "author_id", "title", "pages"]);
        expect(yield* migrator.history(v1)).toHaveLength(1);
        const rows = yield* rawQuery<{ title: string }>(`SELECT title FROM books ORDER BY id`);
        expect(rows.map((row) => row.title)).toEqual(["The Dispossessed", "Mort"]);
        // The declaration still plans the same change.
        expect((yield* migrator.plan(v2)).changes).toHaveLength(1);
      }));

    test("adds a unique constraint, then enforces it", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const authors = Table.make("authors", {
          id: columns.integer().autoIncrement(),
          name: columns.text().unique(),
        });
        const v2 = Database.make("lib", { authors, books: books1 });
        yield* migrator.apply(v2);
        const err = yield* failure(
          rawQuery(`INSERT INTO authors (name) VALUES ('Mort'), ('Mort')`),
        );
        expect(err._tag).toBe("SqlError");
        // And removes it again.
        yield* migrator.apply(v1, { allowRevert: true });
        yield* rawQuery(`INSERT INTO authors (name) VALUES ('Twin'), ('Twin')`);
      }));

    test("changes a column default for new rows only", () =>
      Effect.gen(function* () {
        const t1 = Table.make("counters", {
          id: columns.integer().autoIncrement(),
          n: columns.integer().default(1),
        });
        yield* migrator.apply(Database.make("lib", { counters: t1 }));
        yield* rawQuery(`INSERT INTO counters (id) VALUES (1)`);
        const t2 = Table.make("counters", {
          id: columns.integer().autoIncrement(),
          n: columns.integer().default(2),
        });
        yield* migrator.apply(Database.make("lib", { counters: t2 }));
        yield* rawQuery(`INSERT INTO counters (id) VALUES (2)`);
        const rows = yield* rawQuery<{ n: number | bigint }>(`SELECT n FROM counters ORDER BY id`);
        expect(rows.map((row) => Number(row.n))).toEqual([1, 2]);
      }));

    test("non-finite number defaults", () =>
      Effect.gen(function* () {
        const limits = Table.make("limits", {
          id: columns.integer().autoIncrement(),
          hi: columns.real().default(Infinity),
          lo: columns.real().default(-Infinity),
        });
        const lib = Database.make("lib", { limits });
        yield* migrator.apply(lib);
        const db = yield* Client.make(lib);
        const [row] = yield* db.insert(limits).values({}).returning();
        expect(row).toMatchObject({ hi: Infinity, lo: -Infinity });
      }));

    // SQLite stores NaN as NULL.
    describe.runIf(h.dialect.name === "postgres")("postgres only", () => {
      test("NaN number defaults", () =>
        Effect.gen(function* () {
          const nans = Table.make("nans", {
            id: columns.integer().autoIncrement(),
            nan: columns.real().default(NaN),
          });
          const lib = Database.make("lib", { nans });
          yield* migrator.apply(lib);
          const db = yield* Client.make(lib);
          const [row] = yield* db.insert(nans).values({}).returning();
          expect(row).toMatchObject({ nan: NaN });
        }));
    });

    test("adds a foreign key to an existing table", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* seedV1();
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer().nullable(),
          editorId: columns
            .integer()
            .named("editor_id")
            .nullable()
            .references(() => authors1.id),
        });
        yield* migrator.apply(Database.make("lib", { authors: authors1, books }));
        yield* rawQuery(`UPDATE books SET editor_id = 2 WHERE id = 1`);
        const err = yield* failure(rawQuery(`UPDATE books SET editor_id = 99 WHERE id = 1`));
        expect(err._tag).toBe("SqlError");
      }));

    test("table-level constraints: composite keys, checks and cascades, added and changed", () =>
      Effect.gen(function* () {
        const versions1 = Table.make("versions", versionColumns(columns), (table) => [
          Constraint.primaryKey({ columns: [table.id, table.version] }),
          Constraint.check("versions_words_check", gte(table.words, 0)),
        ]);
        const links1 = Table.make("links", linkColumns(), (table) => [
          Constraint.unique().on(table.versionId, table.url),
          Constraint.foreignKey({
            columns: [table.versionId, table.version],
            foreignColumns: [versions1.id, versions1.version],
            onDelete: "cascade",
            onUpdate: "cascade",
          }),
        ]);
        yield* migrator.apply(Database.make("lib", { links: links1, versions: versions1 }));
        yield* rawQuery(`INSERT INTO versions (id, version) VALUES (1, 1), (2, 1)`);
        yield* rawQuery(
          `INSERT INTO links (version_id, version, url) VALUES (1, 1, 'a'), (2, 1, 'b')`,
        );
        const rejected = yield* Effect.forEach(
          [
            `INSERT INTO versions (id, version) VALUES (1, 1)`,
            `INSERT INTO versions (id, version, words) VALUES (3, 1, -1)`,
            `INSERT INTO links (version_id, version, url) VALUES (1, 1, 'a')`,
            `INSERT INTO links (version_id, version, url) VALUES (1, 7, 'c')`,
          ],
          (bad) => Effect.map(failure(rawQuery(bad)), (error) => error._tag),
          { concurrency: 1 },
        );
        expect(rejected).toEqual(["SqlError", "SqlError", "SqlError", "SqlError"]);
        yield* rawQuery(`UPDATE versions SET version = 2 WHERE id = 1`);
        yield* rawQuery(`DELETE FROM versions WHERE id = 2`);
        const rows = yield* rawQuery<{ version: number | bigint; url: string }>(
          `SELECT version, url FROM links ORDER BY url`,
        );
        expect(rows.map((row) => [Number(row.version), row.url])).toEqual([[2, "a"]]);

        // v2: a stricter check, no unique constraint, a RESTRICT foreign key.
        const versions2 = Table.make("versions", versionColumns(columns), (table) => [
          Constraint.primaryKey({ columns: [table.id, table.version] }),
          Constraint.check("versions_words_check", gte(table.words, 1)),
        ]);
        const links2 = Table.make("links", linkColumns(), (table) => [
          Constraint.foreignKey({
            columns: [table.versionId, table.version],
            foreignColumns: [versions2.id, versions2.version],
            onDelete: "restrict",
          }),
        ]);
        yield* rawQuery(`UPDATE versions SET words = 1`);
        const v2 = Database.make("lib", { links: links2, versions: versions2 });
        yield* migrator.apply(v2);
        expect((yield* migrator.plan(v2)).changes).toEqual([]);
        yield* rawQuery(`INSERT INTO links (version_id, version, url) VALUES (1, 2, 'a')`);
        const rejected2 = yield* Effect.forEach(
          [`INSERT INTO versions (id, version) VALUES (5, 1)`, `DELETE FROM versions WHERE id = 1`],
          (bad) => Effect.map(failure(rawQuery(bad)), (error) => error._tag),
          { concurrency: 1 },
        );
        expect(rejected2).toEqual(["SqlError", "SqlError"]);
      }));

    test("creates views after their tables and recreates them when the tables change", () =>
      Effect.gen(function* () {
        const titles1 = View.make("book_titles", (queryBuilders) =>
          queryBuilders
            .select({ title: books1.title, author: authors1.name })
            .from(books1)
            .innerJoin(authors1, eq(books1.authorId, authors1.id)),
        );
        // Declared before its tables.
        yield* migrator.apply(
          Database.make("lib", { titles: titles1, authors: authors1, books: books1 }),
        );
        yield* seedV1();
        expect(yield* relations).toEqual(["authors", "book_titles", "books"]);

        // Change the type of a column the view reads.
        const books = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.text().nullable(),
        });
        const titles2 = View.make("book_titles", (queryBuilders) =>
          queryBuilders
            .select({ title: books.title, author: authors1.name, pages: books.pages })
            .from(books)
            .innerJoin(authors1, eq(books.authorId, authors1.id)),
        );
        const v2 = Database.make("lib", { titles: titles2, authors: authors1, books });
        yield* migrator.apply(v2);
        const db = yield* Client.make(v2);
        const rows = yield* db.select().from(titles2).orderBy(titles2.title);
        expect(rows).toEqual([
          { title: "Mort", author: "Pratchett", pages: Option.none() },
          { title: "The Dispossessed", author: "Le Guin", pages: Option.some("387") },
        ]);
      }));

    test("drops views, indexes and raw objects that are no longer declared", () =>
      Effect.gen(function* () {
        const view = View.make("short_books", (queryBuilders) =>
          queryBuilders.select({ title: books1.title }).from(books1),
        );
        const index = Index.make("books_title_idx", books1, [books1.title]);
        const extra = SchemaObject.raw("extra_table", {
          create: `CREATE TABLE extra (x integer)`,
          drop: `DROP TABLE extra`,
        });
        yield* migrator.apply(
          Database.make("lib", { authors: authors1, books: books1, view, index, extra }),
        );
        expect(yield* relations).toEqual(["authors", "books", "extra", "short_books"]);
        const plan = yield* migrator.apply(v1);
        expect(plan.destructive).toBe(false);
        expect(yield* relations).toEqual(["authors", "books"]);
      }));

    test("recreates an index whose definition changes", () =>
      Effect.gen(function* () {
        const i1 = Index.make("books_idx", books1, [books1.title]);
        yield* migrator.apply(Database.make("lib", { authors: authors1, books: books1, i1 }));
        yield* seedV1();
        const i2 = Index.make("books_idx", books1, [books1.title], { unique: true });
        const plan = yield* migrator.apply(
          Database.make("lib", { authors: authors1, books: books1, i2 }),
        );
        expect(plan.statements.join("\n")).toMatch(/CREATE UNIQUE INDEX "books_idx"/);
        const err = yield* failure(
          rawQuery(`INSERT INTO books (author_id, title) VALUES (1, 'Mort')`),
        );
        expect(err._tag).toBe("SqlError");
      }));

    test("index expressions and partial indexes", () =>
      Effect.gen(function* () {
        const lower = Index.make("authors_lower_idx", authors1, [sql`lower(${authors1.name})`], {
          unique: true,
        });
        yield* migrator.apply(Database.make("lib", { authors: authors1, books: books1, lower }));
        yield* rawQuery(`INSERT INTO authors (name) VALUES ('Ada')`);
        const err = yield* failure(rawQuery(`INSERT INTO authors (name) VALUES ('ADA')`));
        expect(err._tag).toBe("SqlError");
      }));

    test("tracks each declared database separately in one connection", () =>
      Effect.gen(function* () {
        const other = Table.make("other", { id: columns.integer().autoIncrement() });
        const db2 = Database.make("second", { other });
        yield* migrator.apply(v1);
        yield* migrator.apply(db2);
        expect((yield* migrator.apply(v1)).changes).toEqual([]);
        expect((yield* migrator.apply(db2)).changes).toEqual([]);
        expect(yield* migrator.history(v1)).toHaveLength(1);
        expect(yield* migrator.history(db2)).toHaveLength(1);
        expect(yield* relations).toEqual(["authors", "books", "other"]);
      }));

    test("a corrupt state row is a StateError", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        yield* rawQuery(`UPDATE _effect_orm_schema SET snapshot = '{"version": 99}'`);
        const err = yield* failure(migrator.plan(v1));
        expect(err._tag).toBe("StateError");
      }));

    test("migrates many versions in a row", () =>
      Effect.gen(function* () {
        const cols: Record<string, ReturnType<typeof columns.text>> = {};
        // Version i adds column c{i} and writes a row with it.
        const version = Effect.fnUntraced(function* (index: number) {
          // SAFETY: the columns are typed loosely to build a table of many versions.
          cols[`c${index}`] = columns.text().nullable() as never;
          const table = Table.make("wide", { id: columns.integer().autoIncrement(), ...cols });
          yield* migrator.apply(Database.make("lib", { wide: table }));
          yield* rawQuery(`INSERT INTO wide (c${index}) VALUES ('v${index}')`);
        });
        yield* Effect.forEach(Array.range(0, 7), version, { concurrency: 1, discard: true });
        expect(yield* columnsOf("wide")).toHaveLength(9);
        expect(yield* migrator.history(Database.make("lib", {}))).toHaveLength(8);
        const rows = yield* rawQuery(`SELECT * FROM wide`);
        expect(rows).toHaveLength(8);
      }));

    test("raw SchemaObjects run their SQL", () =>
      Effect.gen(function* () {
        const seq = SchemaObject.raw("ten", {
          create: `CREATE VIEW ten AS SELECT 10 AS n`,
          drop: `DROP VIEW ten`,
        });
        yield* migrator.apply(Database.make("lib", { seq }));
        const rows = yield* rawQuery<{ n: unknown }>(`SELECT n FROM ten`);
        expect(Number(Array.getUnsafe(rows, 0).n)).toBe(10);
      }));

    test("an effect/sql Migrator loader as a version step, recorded in its table", () =>
      Effect.gen(function* () {
        const ran: globalThis.Array<string> = [];
        const migration = (name: string) =>
          Effect.gen(function* () {
            ran.push(name);
            const client = yield* SqlClient.SqlClient;
            yield* client.unsafe(`UPDATE books SET pages = 0 WHERE pages IS NULL`);
          });
        yield* migrator.apply(v1);
        yield* seedV1();
        // Pretend effect/sql's migrator already ran migration 1.
        yield* EffectMigrator.make({})({
          loader: EffectMigrator.fromRecord({ "1_first": migration("first") }),
        });
        expect(ran).toEqual(["first"]);
        // The next version adds a column, so the database is at v1 and runs the step.
        const books2 = Table.make("books", {
          id: columns.integer().autoIncrement(),
          authorId: columns
            .integer()
            .named("author_id")
            .references(() => authors1.id),
          title: columns.text(),
          pages: columns.integer().nullable(),
          isbn: columns.text().nullable(),
        });
        const v2 = Database.add(
          v1,
          { authors: authors1, books: books2 },
          Migration.fromEffectMigrator({
            loader: EffectMigrator.fromRecord({
              "1_first": migration("first again"),
              "2_second": migration("second"),
            }),
          }),
        );
        yield* migrator.apply(v2);
        expect(ran).toEqual(["first", "second"]);
        const recorded = yield* rawQuery<{ migration_id: unknown }>(
          `SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`,
        );
        expect(recorded.map((result) => Number(result.migration_id))).toEqual([1, 2]);
        const pages = yield* rawQuery<{ pages: unknown }>(`SELECT pages FROM books ORDER BY id`);
        expect(pages.map((page) => Number(page.pages))).toEqual([387, 0]);
      }));

    test("a step that only moves data runs on a database older than its chain, once", () =>
      Effect.gen(function* () {
        let runs = 0;
        const app = Database.add(v1, { ...v1.objects }, () =>
          Effect.gen(function* () {
            runs++;
            yield* rawQuery(`UPDATE books SET pages = 1 WHERE pages IS NULL`);
          }),
        );
        yield* migrator.apply(v1);
        yield* seedV1();
        yield* migrator.apply(app);
        yield* migrator.apply(app);
        expect(runs).toBe(1);
        expect(yield* rawQuery(`SELECT id FROM books WHERE pages IS NULL`)).toEqual([]);
      }));

    test("baseline records the steps of a chain the database is already past", () =>
      Effect.gen(function* () {
        const app = Database.add(v1, { ...v1.objects }, () => rawQuery(`DELETE FROM books`));
        yield* migrator.apply(v1);
        yield* seedV1();
        expect((yield* migrator.baseline(app)).recorded).toBe(true);
        expect((yield* migrator.baseline(app)).recorded).toBe(false);
        yield* migrator.apply(app);
        expect(yield* rawQuery(`SELECT id FROM books`)).not.toEqual([]);
      }));

    describe.runIf(h.name === "postgres")("on Postgres", () => {
      test('lock: "fail" gives a LockedError while another migration holds the lock', () =>
        Effect.gen(function* () {
          const other = yield* h.connect;
          const holding = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            other.withTransaction(
              Effect.gen(function* () {
                yield* other.unsafe(`SELECT pg_advisory_xact_lock(hashtext('effect-orm/migrate'))`);
                yield* Deferred.succeed(holding, undefined);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(holding);
          const error = yield* failure(migrator.apply(v1, { lock: "fail" }));
          expect(error._tag).toBe("LockedError");
          expect(yield* relations).toEqual([]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          yield* migrator.apply(v1, { lock: "fail" });
          expect(yield* relations).toEqual(["authors", "books"]);
        }));
    });
  });
};
