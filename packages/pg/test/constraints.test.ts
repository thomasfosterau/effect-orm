import { plain } from "./plain.ts";
import * as TestPglite from "./pglite.ts";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  between,
  Client,
  Constraint,
  Database,
  Dialect,
  eq,
  excluded,
  gte,
  Snapshot,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import { Catalog, Column, Migrator } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const constraintsOf = (table: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sqlClient) =>
      sqlClient.unsafe<{ name: string; def: string }>(
        `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = '"${table}"'::regclass AND contype <> 'n' ORDER BY conname`,
      ).withoutTransform,
  );

// A versioned chain: notes keyed by (id, version), revisions referencing them as pairs.
const notesColumns = () => ({
  id: Column.integer(),
  version: Column.integer(),
  slug: Column.text().nullable(),
  ownerId: Column.integer()
    .named("owner_id")
    .nullable()
    .references(() => owners.id, { onDelete: "set null", name: "notes_owner_fk" }),
  words: Column.integer().default(0),
});

const notes = Table.make("notes", notesColumns(), (table) => [
  Constraint.primaryKey({ columns: [table.id, table.version] }),
  Constraint.unique("notes_owner_slug_key").on(table.ownerId, table.slug).nullsNotDistinct(),
  Constraint.check("notes_words_check", gte(table.words, 0)),
]);

const owners = Table.make("owners", {
  id: Column.integer().primaryKey(),
  name: Column.text(),
});

const revisionsColumns = () => ({
  noteId: Column.integer().named("note_id"),
  noteVersion: Column.integer().named("note_version"),
  body: Column.text(),
});

const revisions = Table.make("revisions", revisionsColumns(), (table) => [
  Constraint.foreignKey({
    columns: [table.noteId, table.noteVersion],
    foreignColumns: [notes.id, notes.version],
    onDelete: "cascade",
    onUpdate: "cascade",
  }),
]);

const app = Database.make("app", { revisions, notes, owners });

const snapshot = (objects: Database.Objects) =>
  Snapshot.fromDatabase(Database.make("x", objects), Dialect.postgres);

const failed = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((value) => value._tag),
  );

describe("Postgres constraints", () => {
  it.effect("creates composite keys, unique, check and foreign key constraints", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(app);
        // Referenced tables come first, whatever the declaration order.
        expect(plan.statements).toEqual([
          `CREATE TABLE "owners" (
  "id" integer PRIMARY KEY,
  "name" text NOT NULL
)`,
          `CREATE TABLE "notes" (
  "id" integer NOT NULL,
  "version" integer NOT NULL,
  "slug" text,
  "owner_id" integer CONSTRAINT "notes_owner_fk" REFERENCES "owners"("id") ON DELETE SET NULL,
  "words" integer NOT NULL DEFAULT 0,
  CONSTRAINT "notes_pkey" PRIMARY KEY ("id", "version"),
  CONSTRAINT "notes_owner_slug_key" UNIQUE NULLS NOT DISTINCT ("owner_id", "slug"),
  CONSTRAINT "notes_words_check" CHECK ("words" >= 0)
)`,
          `CREATE TABLE "revisions" (
  "note_id" integer NOT NULL,
  "note_version" integer NOT NULL,
  "body" text NOT NULL,
  CONSTRAINT "revisions_note_id_note_version_fkey" FOREIGN KEY ("note_id", "note_version") REFERENCES "notes"("id", "version") ON DELETE CASCADE ON UPDATE CASCADE
)`,
        ]);
        expect((yield* Migrator.apply(app)).changes).toEqual([]);
        expect(
          Table.primaryKeyColumns(notes).map((primaryKeyColumn) => primaryKeyColumn.name),
        ).toEqual(["id", "version"]);
        expect(Table.primaryKey(notes)).toEqual(Option.none());
        expect(Option.map(Table.primaryKey(owners), (anyColumn) => anyColumn.name)).toEqual(
          Option.some("id"),
        );
      }),
    ),
  );

  it.effect("verifies them against the catalogs, and finds an action that differs", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        expect(yield* Catalog.verify(app)).toEqual({
          differences: [],
          unchecked: ["checks (notes_words_check): expressions are not compared"],
        });
        const restrict = Table.make("revisions", revisionsColumns(), (table) => [
          Constraint.foreignKey({
            columns: [table.noteId, table.noteVersion],
            foreignColumns: [notes.id, notes.version],
            onDelete: "restrict",
          }),
        ]);
        const plainNotes = Table.make("notes", notesColumns(), (table) => [
          Constraint.primaryKey({ columns: [table.id, table.version] }),
          Constraint.unique("notes_owner_slug_key").on(table.ownerId, table.slug),
        ]);
        const changed = yield* Catalog.verify(
          Database.make("app", { revisions: restrict, notes: plainNotes, owners }),
        );
        expect(changed.differences).toEqual([
          "unique notes(owner_id, slug): declared as is, but the database has nulls not distinct",
          "foreign key revisions(note_id, note_version): declared notes(id, version) on delete restrict, but the database has notes(id, version) on delete cascade on update cascade",
          "check notes_words_check on notes: in the database, but not declared",
        ]);
      }),
    ),
  );

  it.effect("enforces them", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(owners).values({ id: 1, name: "Ada" });
        yield* db.insert(notes).values({ id: 1, version: 1, ownerId: 1, slug: "a" });
        yield* db.insert(revisions).values({ noteId: 1, noteVersion: 1, body: "first" });

        // CHECK
        expect(yield* failed(db.insert(notes).values({ id: 2, version: 1, words: -1 }))).toBe(
          "CheckViolation",
        );
        // Composite primary key
        expect(yield* failed(db.insert(notes).values({ id: 1, version: 1 }))).toBe(
          "UniqueViolation",
        );
        // NULLS NOT DISTINCT: a second (NULL, NULL) collides.
        yield* db.insert(notes).values({ id: 2, version: 1 });
        expect(yield* failed(db.insert(notes).values({ id: 3, version: 1 }))).toBe(
          "UniqueViolation",
        );
        // Composite foreign key
        expect(
          yield* failed(db.insert(revisions).values({ noteId: 1, noteVersion: 9, body: "x" })),
        ).toBe("ForeignKeyViolation");

        // Upsert on the composite key.
        yield* db
          .insert(notes)
          .values({ id: 1, version: 1, words: 5 })
          .onConflictDoUpdate({
            target: [notes.id, notes.version],
            set: { words: excluded(notes.words) },
          });

        // ON UPDATE CASCADE carries the new key to the revisions.
        yield* db.update(notes).set({ version: 2 }).where(eq(notes.id, 1));
        expect(yield* db.select({ v: revisions.noteVersion }).from(revisions)).toEqual([{ v: 2 }]);

        // ON DELETE SET NULL, then ON DELETE CASCADE.
        yield* db.deleteFrom(owners).where(eq(owners.id, 1));
        expect(
          plain(
            yield* db
              .select({ owner: notes.ownerId, words: notes.words })
              .from(notes)
              .where(eq(notes.id, 1)),
          ),
        ).toEqual([{ owner: null, words: 5 }]);
        yield* db.deleteFrom(notes).where(eq(notes.id, 1));
        expect(yield* db.select().from(revisions)).toEqual([]);
      }),
    ),
  );

  it.effect("drops and adds constraints whose definition changes, by name", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const notes2 = Table.make(
          "notes",
          {
            ...notesColumns(),
            // The column foreign key's action changes.
            ownerId: Column.integer()
              .named("owner_id")
              .nullable()
              .references(() => owners.id, { onDelete: "cascade", name: "notes_owner_fk" }),
          },
          (table) => [
            Constraint.primaryKey({ columns: [table.id, table.version] }),
            // The unique constraint goes, the check changes, another check is added.
            Constraint.check("notes_words_check", between(table.words, 0, 100000)),
            Constraint.check("notes_slug_check", sql`${table.slug} <> ''`),
          ],
        );
        const revisions2 = Table.make("revisions", revisionsColumns(), (table) => [
          Constraint.foreignKey({
            columns: [table.noteId, table.noteVersion],
            foreignColumns: [notes2.id, notes2.version],
            onDelete: "restrict",
          }),
        ]);
        const v2 = Database.make("app", { revisions: revisions2, notes: notes2, owners });
        const plan = yield* Migrator.apply(v2);
        expect(plan.changes.map(Snapshot.describe)).toEqual([
          "alter column notes.owner_id, drop constraint notes.notes_owner_slug_key, drop constraint notes.notes_words_check, add constraint notes.notes_words_check, add constraint notes.notes_slug_check",
          "drop constraint revisions.revisions_note_id_note_version_fkey, add constraint revisions.revisions_note_id_note_version_fkey",
        ]);
        expect(plan.statements).toEqual([
          `ALTER TABLE "notes" DROP CONSTRAINT IF EXISTS "notes_owner_slug_key"`,
          `ALTER TABLE "notes" DROP CONSTRAINT IF EXISTS "notes_words_check"`,
          `ALTER TABLE "notes" DROP CONSTRAINT IF EXISTS "notes_owner_fk"`,
          `ALTER TABLE "notes" ADD CONSTRAINT "notes_owner_fk" FOREIGN KEY ("owner_id") REFERENCES "owners"("id") ON DELETE CASCADE`,
          `ALTER TABLE "notes" ADD CONSTRAINT "notes_words_check" CHECK ("words" BETWEEN 0 AND 100000)`,
          `ALTER TABLE "notes" ADD CONSTRAINT "notes_slug_check" CHECK ("slug" <> '')`,
          `ALTER TABLE "revisions" DROP CONSTRAINT IF EXISTS "revisions_note_id_note_version_fkey"`,
          `ALTER TABLE "revisions" ADD CONSTRAINT "revisions_note_id_note_version_fkey" FOREIGN KEY ("note_id", "note_version") REFERENCES "notes"("id", "version") ON DELETE RESTRICT`,
        ]);
        expect(plan.destructive).toBe(false);
        expect(yield* constraintsOf("notes")).toEqual([
          {
            name: "notes_owner_fk",
            def: "FOREIGN KEY (owner_id) REFERENCES owners(id) ON DELETE CASCADE",
          },
          { name: "notes_pkey", def: "PRIMARY KEY (id, version)" },
          { name: "notes_slug_check", def: "CHECK ((slug <> ''::text))" },
          { name: "notes_words_check", def: "CHECK (((words >= 0) AND (words <= 100000)))" },
        ]);
        expect((yield* Migrator.apply(v2)).changes).toEqual([]);
      }),
    ),
  );

  it.effect("renames a column foreign key when only its constraint name changes", () =>
    run(
      Effect.gen(function* () {
        const users = Table.make("users", { id: Column.text().primaryKey() });
        const posts1 = Table.make("posts", {
          id: Column.integer().primaryKey(),
          authorId: Column.text()
            .named("author_id")
            .references(() => users.id, { name: "posts_author_v1" }),
        });
        yield* Migrator.apply(Database.make("app", { users, posts: posts1 }));

        const posts2 = Table.make("posts", {
          id: Column.integer().primaryKey(),
          authorId: Column.text()
            .named("author_id")
            .references(() => users.id, { name: "posts_author_v2" }),
        });
        const renamed = Database.make("app", { users, posts: posts2 });
        expect((yield* Migrator.apply(renamed)).statements).toEqual([
          `ALTER TABLE "posts" RENAME CONSTRAINT "posts_author_v1" TO "posts_author_v2"`,
        ]);
        expect(yield* constraintsOf("posts")).toEqual([
          {
            name: "posts_author_v2",
            def: "FOREIGN KEY (author_id) REFERENCES users(id)",
          },
          { name: "posts_pkey", def: "PRIMARY KEY (id)" },
        ]);

        const posts3 = Table.make("posts", {
          id: Column.integer().primaryKey(),
          authorId: Column.text()
            .named("author_id")
            .collate("C")
            .references(() => users.id, { name: "posts_author_v3" }),
        });
        expect(
          (yield* Migrator.apply(Database.make("app", { users, posts: posts3 }))).statements,
        ).toEqual([
          `ALTER TABLE "posts" DROP CONSTRAINT IF EXISTS "posts_author_v2"`,
          `ALTER TABLE "posts" ALTER COLUMN "author_id" TYPE text COLLATE "C"`,
          `ALTER TABLE "posts" ADD CONSTRAINT "posts_author_v3" FOREIGN KEY ("author_id") REFERENCES "users"("id")`,
        ]);
      }),
    ),
  );

  it.effect("moves a primary key from a column to a composite constraint", () =>
    run(
      Effect.gen(function* () {
        const tags1 = Table.make("tags", {
          id: Column.integer().primaryKey(),
          name: Column.text(),
        });
        yield* Migrator.apply(Database.make("tags", { tags: tags1 }));
        const tags2 = Table.make(
          "tags",
          { id: Column.integer(), lang: Column.text().default("en"), name: Column.text() },
          (table) => [Constraint.primaryKey({ columns: [table.id, table.lang] })],
        );
        const plan = yield* Migrator.apply(Database.make("tags", { tags: tags2 }));
        expect(plan.statements).toEqual([
          `ALTER TABLE "tags" DROP CONSTRAINT IF EXISTS "tags_pkey"`,
          `ALTER TABLE "tags" ADD COLUMN "lang" text NOT NULL DEFAULT 'en'`,
          `ALTER TABLE "tags" ADD CONSTRAINT "tags_pkey" PRIMARY KEY ("id", "lang")`,
        ]);
        expect(yield* constraintsOf("tags")).toEqual([
          { name: "tags_pkey", def: "PRIMARY KEY (id, lang)" },
        ]);
      }),
    ),
  );

  it("rejects constraints that cannot be right", () => {
    const other = Table.make("other", { id: Column.integer().primaryKey() });
    // @ts-expect-error a column of another table: snapshot checks at run time too.
    const firstTable = Table.make("a", { id: Column.integer() }, () => [
      Constraint.primaryKey({ columns: [other.id] }),
    ]);
    expect(() => snapshot({ a: firstTable, other })).toThrow(
      "column other.id is from another table",
    );
    const secondTable = Table.make("b", { id: Column.integer().primaryKey() }, (table) => [
      Constraint.primaryKey({ columns: [table.id] }),
    ]);
    expect(() => snapshot({ b: secondTable })).toThrow(
      "a primary key constraint and a .primaryKey() column",
    );
    const thirdTable = Table.make("c", { n: Column.integer() }, (table) => [
      Constraint.check("c_check", gte(table.n, 0)),
      Constraint.check("c_check", gte(table.n, 1)),
    ]);
    expect(() => snapshot({ c: thirdTable })).toThrow("two constraints named c_check");
  });
});
