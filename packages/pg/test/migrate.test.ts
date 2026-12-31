import { plain } from "./plain.ts";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  count,
  Database,
  desc,
  eq,
  excluded,
  Query,
  scalar,
  sql as expression,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Catalog, Column, Function, Migrator, Trigger, Type } from "../src/index.ts";
import {
  app,
  email,
  happyPeople,
  notes,
  notesByPerson,
  people,
  peopleTouch,
  touch,
} from "./schema.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const objects = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql.unsafe<{ o: string }>(`
    SELECT 'type:' || typname AS o FROM pg_type WHERE typname IN ('mood', 'email')
    UNION ALL SELECT 'function:' || proname FROM pg_proc WHERE proname = 'touch_updated_at'
    UNION ALL SELECT 'table:' || tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE '\\_%'
    UNION ALL SELECT 'view:' || viewname FROM pg_views WHERE schemaname = 'public'
    UNION ALL SELECT 'index:' || indexname FROM pg_indexes WHERE indexname = 'notes_person_idx'
    UNION ALL SELECT 'trigger:' || tgname FROM pg_trigger WHERE NOT tgisinternal
    ORDER BY 1`).withoutTransform,
).pipe(Effect.map((rows) => rows.map((row) => row.o)));

const head = (statement: string) => statement.split(/[\s(]/).slice(0, 3).join(" ");

describe("Postgres migrator", () => {
  it.effect(
    "creates types and functions before the tables, views, indexes and triggers that use them",
    () =>
      run(
        Effect.gen(function* () {
          const plan = yield* Migrator.apply(app);
          expect(plan.statements.map(head)).toEqual([
            `CREATE DOMAIN "email"`,
            `CREATE TYPE "mood"`,
            `CREATE TABLE "people"`,
            `CREATE TABLE "notes"`,
            `CREATE VIEW "happy_people"`,
            `CREATE INDEX "notes_person_idx"`,
            `CREATE OR REPLACE`,
            `CREATE TRIGGER "people_touch"`,
          ]);
          expect(plan.statements[0]).toBe(
            `CREATE DOMAIN "email" AS text CONSTRAINT "email_check" CHECK (VALUE ~ '^[^@]+@[^@]+$')`,
          );
          expect(yield* objects).toEqual([
            "function:touch_updated_at",
            "index:notes_person_idx",
            "table:notes",
            "table:people",
            "trigger:people_touch",
            "type:email",
            "type:mood",
            "view:happy_people",
          ]);
          expect((yield* Migrator.apply(app)).changes).toEqual([]);
        }),
      ),
  );

  it.effect("runs typed queries: enums, domains, jsonb, timestamps and triggers", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const [ada] = yield* db
          .insert(people)
          .values({ name: "Ada", email: "ada@example.com", age: 36 })
          .returning();
        assert.isDefined(ada);
        expect(plain(ada)).toMatchObject({
          mood: "happy",
          settings: { theme: "light" },
          updatedAt: null,
        });
        yield* db.insert(people).values({ name: "Bob", email: "bob@example.com", mood: "sad" });
        yield* db.insert(notes).values([
          { personId: ada.id, body: "one", pinned: true },
          { personId: ada.id, body: "two" },
        ]);

        // The domain's CHECK holds.
        const bad = yield* db.insert(people).values({ name: "X", email: "nope" }).pipe(Effect.flip);
        expect(bad._tag).toBe("CheckViolation");

        // The trigger sets updated_at.
        const [updated] = yield* db
          .update(people)
          .set({ settings: { theme: "dark" } })
          .where(eq(people.id, ada.id))
          .returning({ settings: people.settings, updatedAt: people.updatedAt });
        assert.isDefined(updated);
        expect(updated.settings).toEqual({ theme: "dark" });
        expect(updated.updatedAt).not.toBeNull();

        expect(plain(yield* db.select().from(happyPeople))).toEqual([
          { id: 1, name: "Ada", age: 36 },
        ]);
        const counts = yield* db
          .select({ name: people.name, notes: count(notes.id) })
          .from(people)
          .leftJoin(notes, eq(notes.personId, people.id))
          .groupBy(people.id)
          .orderBy(desc(count(notes.id)));
        expect(counts).toEqual([
          { name: "Ada", notes: 2 },
          { name: "Bob", notes: 0 },
        ]);
        expect(
          yield* db.select({ body: notes.body }).from(notes).orderBy(notes.id).offset(1),
        ).toEqual([{ body: "two" }]);
        const [upserted] = yield* db
          .insert(people)
          .values({ name: "Ada Lovelace", email: "ada@example.com" })
          .onConflictDoUpdate({ target: people.email, set: { name: excluded(people.name) } })
          .returning({ id: people.id, name: people.name });
        expect(upserted).toEqual({ id: 1, name: "Ada Lovelace" });
      }),
    ),
  );

  it.effect("adds enum values in place, and refuses to remove them", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const mood2 = Type.enum("mood", ["happy", "ok", "sad"]);
        const people2 = Table.make("people", {
          ...peopleColumns(),
          mood: Column.enumOf(mood2).default("happy"),
        });
        const v2 = redeclare({ people: people2 });
        const plan = yield* Migrator.apply(v2);
        expect(plan.statements).toEqual([`ALTER TYPE "mood" ADD VALUE 'ok' BEFORE 'sad'`]);
        expect(plan.recreated).toEqual([]);

        const mood3 = Type.enum("mood", ["happy", "ok"]);
        const people3 = Table.make("people", {
          ...peopleColumns(),
          mood: Column.enumOf(mood3).default("happy"),
        });
        const error = yield* Migrator.apply(redeclare({ people: people3 })).pipe(Effect.flip);
        expect(error._tag).toBe("UnsupportedChangeError");
        expect(error.message).toContain("values can only be added");
      }),
    ),
  );

  it.effect(
    "replaces function bodies in place, and recreates functions whose signature changes",
    () =>
      run(
        Effect.gen(function* () {
          yield* Migrator.apply(app);
          const touch2 = Function.trigger(
            "touch_updated_at",
            `BEGIN
  NEW.updated_at := now() + interval '1 second';
  RETURN NEW;
END`,
          );
          const trigger2 = Trigger.make("people_touch", {
            table: people,
            timing: "BEFORE",
            events: ["UPDATE"],
            function: touch2,
          });
          const plan = yield* Migrator.apply(redeclare({ touch: touch2, peopleTouch: trigger2 }));
          expect(plan.statements.map(head)).toEqual([`CREATE OR REPLACE`]);
          expect(plan.recreated).toEqual([]);

          // A new signature: the function is dropped and created.
          const audit = Function.make("audit", {
            args: "msg text",
            returns: "void",
            language: "sql",
            body: "SELECT 1",
          });
          const audit2 = Function.make("audit", {
            args: "msg text, level int",
            returns: "void",
            language: "sql",
            body: "SELECT 1",
          });
          yield* Migrator.apply(redeclare({ audit }));
          const plan2 = yield* Migrator.apply(redeclare({ audit: audit2 }));
          expect(plan2.statements).toEqual([
            `DROP FUNCTION IF EXISTS "audit"(msg text)`,
            expect.stringMatching(/^CREATE OR REPLACE FUNCTION "audit"\(msg text, level int\)/),
          ]);
        }),
      ),
  );

  it.effect("recreates views around a column type change, keeping the data", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(people).values({ name: "Ada", email: "ada@example.com", age: 36 });

        const people2 = Table.make("people", {
          ...peopleColumns(),
          age: Column.bigint().nullable(),
        });
        const view2 = View.make("happy_people", (queryBuilders) =>
          queryBuilders
            .select({ id: people2.id, name: people2.name, age: people2.age })
            .from(people2)
            .where(eq(people2.mood, "happy")),
        );
        const plan = yield* Migrator.apply(redeclare({ people: people2, happyPeople: view2 }));
        expect(plan.statements).toEqual([
          `DROP VIEW IF EXISTS "happy_people"`,
          `ALTER TABLE "people" ALTER COLUMN "age" TYPE bigint USING "age"::bigint`,
          expect.stringMatching(/^CREATE VIEW "happy_people"/),
        ]);
        const db2 = yield* Client.make(redeclare({ people: people2, happyPeople: view2 }));
        expect(plain(yield* db2.select().from(view2))).toEqual([{ id: 1, name: "Ada", age: 36n }]);
      }),
    ),
  );

  it.effect("drops a type after the column that used it changes", () =>
    run(
      Effect.gen(function* () {
        const status = Type.enum("status", ["draft", "live"]);
        const typed = Table.make("pages", {
          id: Column.integer().primaryKey(),
          status: Column.enumOf(status),
        });
        yield* Migrator.apply(Database.make("app", { typed }));
        const untyped = Table.make("pages", {
          id: Column.integer().primaryKey(),
          status: Column.text(),
        });
        const plan = yield* Migrator.apply(Database.make("app", { untyped }));
        expect(plan.statements.map(head)).toEqual([`ALTER TABLE "pages"`, `DROP TYPE IF`]);
      }),
    ),
  );

  it.effect("drops an object first when a new one takes its name", () =>
    run(
      Effect.gen(function* () {
        // A function reads "entries", first a table, then a view.
        const signature = { args: {}, returns: Column.bigint() };
        const table = Table.make("entries", { id: Column.integer().primaryKey() });
        const total = Function.make("total", signature, () =>
          Function.sql(
            expression`${scalar(Query.unbound.select({ n: count() }).from(table))}`.as(
              Schema.BigInt,
            ),
          ),
        );
        yield* Migrator.apply(Database.make("app", { table, total }));
        const rows = Table.make("rows", { id: Column.integer().primaryKey() });
        const view = View.make("entries", (queryBuilders) =>
          queryBuilders.select({ id: rows.id }).from(rows),
        );
        const total2 = Function.make("total", signature, () =>
          Function.sql(
            expression`${scalar(Query.unbound.select({ n: count() }).from(view))}`.as(
              Schema.BigInt,
            ),
          ),
        );
        const plan = yield* Migrator.apply(Database.make("app", { rows, view, total: total2 }), {
          allowDestructive: true,
        });
        expect(plan.statements.map(head)).toEqual([
          `DROP TABLE "entries"`,
          `CREATE TABLE "rows"`,
          `CREATE VIEW "entries"`,
          `CREATE OR REPLACE`,
        ]);
      }),
    ),
  );

  it.effect(
    "reuses a dropped table's constraint names while a foreign key still points to it",
    () =>
      run(
        Effect.gen(function* () {
          const old = Table.make("old", { id: Column.integer(), code: Column.text() }, (table) => [
            Constraint.primaryKey({ name: "shared_pkey", columns: [table.id] }),
            Constraint.unique("shared_key").on(table.code),
          ]);
          const books = Table.make("books", {
            id: Column.integer().primaryKey(),
            owner: Column.integer().references(() => old.id, { name: "books_owner" }),
            code: Column.text(),
          });
          yield* Migrator.apply(Database.make("app", { old, books }));

          const fresh = Table.make("fresh", { id: Column.integer() }, (table) => [
            Constraint.primaryKey({ name: "shared_pkey", columns: [table.id] }),
          ]);
          const books2 = Table.make(
            "books",
            {
              id: Column.integer().primaryKey(),
              owner: Column.integer().references(() => fresh.id, { name: "books_owner" }),
              code: Column.text(),
            },
            (table) => [Constraint.unique("shared_key").on(table.code)],
          );
          const next = Database.make("app", { fresh, books: books2 });
          const plan = yield* Migrator.apply(next, { allowDestructive: true });
          expect(plan.statements.slice(0, 2)).toEqual([
            `ALTER TABLE "old" RENAME CONSTRAINT "shared_pkey" TO "_effect_orm_dropped_1"`,
            `ALTER TABLE "old" RENAME CONSTRAINT "shared_key" TO "_effect_orm_dropped_2"`,
          ]);
          expect(plan.statements.at(-1)).toBe(`DROP TABLE "old"`);
          expect((yield* Catalog.verify(next)).differences).toEqual([]);
        }),
      ),
  );

  it.effect("moves constraint names between tables that stay", () =>
    run(
      Effect.gen(function* () {
        const columns = { id: Column.integer(), code: Column.text() };
        const left = Table.make("left_side", columns, (table) => [
          Constraint.primaryKey({ name: "one", columns: [table.id] }),
          Constraint.unique("three").on(table.code),
        ]);
        const right = Table.make("right_side", columns, (table) => [
          Constraint.primaryKey({ name: "two", columns: [table.id] }),
        ]);
        yield* Migrator.apply(Database.make("app", { left, right }));

        const added = Table.make("added", { id: Column.integer() }, (table) => [
          Constraint.primaryKey({ name: "three", columns: [table.id] }),
        ]);
        // The two keys swap names, and the new table that "left_side" points to takes the third.
        const left2 = Table.make("left_side", columns, (table) => [
          Constraint.primaryKey({ name: "two", columns: [table.id] }),
          Constraint.foreignKey({ columns: [table.id], foreignColumns: [added.id] }),
        ]);
        const right2 = Table.make("right_side", columns, (table) => [
          Constraint.primaryKey({ name: "one", columns: [table.id] }),
        ]);
        const next = Database.make("app", { left: left2, right: right2, added });
        yield* Migrator.apply(next);
        expect((yield* Catalog.verify(next)).differences).toEqual([]);
      }),
    ),
  );

  it.effect("alters domains in place", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const email2 = Type.domain("email", "text", Schema.String, { check: "VALUE LIKE '%@%'" });
        const people2 = Table.make("people", {
          ...peopleColumns(),
          email: Column.domainOf(email2).unique(),
        });
        const plan = yield* Migrator.apply(redeclare({ people: people2 }));
        expect(plan.statements).toEqual([
          `ALTER DOMAIN "email" DROP CONSTRAINT IF EXISTS "email_check"`,
          `ALTER DOMAIN "email" ADD CONSTRAINT "email_check" CHECK (VALUE LIKE '%@%')`,
        ]);
        void email;
      }),
    ),
  );

  it.effect("baselines a database another tool migrated, so the next plan is empty", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // As another tool would have left it: the statements, but no state.
        const first = yield* Migrator.plan(app);
        yield* Effect.forEach(first.statements, (statement) => sql.unsafe(statement), {
          concurrency: 1,
          discard: true,
        });

        const baselined = yield* Migrator.baseline(app);
        expect(baselined.recorded).toBe(true);
        expect((yield* Migrator.plan(app)).statements).toEqual([]);
        expect((yield* Migrator.history(app)).map((h) => h.statements)).toEqual([[]]);

        expect((yield* Migrator.baseline(app)).recorded).toBe(false);

        const people2 = Table.make("people", {
          ...peopleColumns(),
          nickname: Column.text().nullable(),
        });
        const refused = yield* Effect.flip(Migrator.baseline(redeclare({ people: people2 })));
        expect(refused._tag).toBe("BaselineError");
        expect(refused.message).toContain("add column people.nickname");
      }),
    ),
  );
});

// --- helpers -----------------------------------------------------------------

function peopleColumns() {
  return {
    id: Column.integer().autoIncrement(),
    name: Column.text(),
    email: Column.domainOf(email).unique(),
    mood: Column.enumOf(Type.enum("mood", ["happy", "sad"])).default("happy"),
    age: Column.integer().nullable(),
    settings: Column.jsonb(Schema.Struct({ theme: Schema.Literals(["light", "dark"]) })).default({
      theme: "light",
    }),
    updatedAt: Column.timestamp().named("updated_at").nullable(),
  };
}

/** The app database with some objects swapped out. */
function redeclare(overrides: Database.Objects) {
  // SAFETY: the overrides replace objects under the same keys, so the record keeps `app`'s objects'
  // type.
  return Database.make("app", {
    people,
    notes,
    happyPeople,
    notesByPerson,
    touch,
    peopleTouch,
    ...overrides,
  } as typeof app.objects);
}

describe("Catalog.verify", () => {
  it.effect("finds no drift after apply, and reports changes made behind the migrator's back", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const clean = yield* Catalog.verify(app);
        expect(clean.differences).toEqual([]);

        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`ALTER TABLE "people" ADD COLUMN "nickname" text`);
        yield* sql.unsafe(`ALTER TABLE "people" ALTER COLUMN "name" DROP NOT NULL`);
        yield* sql.unsafe(`DROP INDEX "notes_person_idx"`);
        yield* sql.unsafe(`CREATE INDEX "people_age_idx" ON "people" ("age" DESC)`);
        const drifted = yield* Catalog.verify(app);
        expect(drifted.differences).toEqual([
          "column people.name: declared text not null, but the database has text",
          "column people.nickname: in the database (text), but not declared",
          "index notes_person_idx: declared, but not in the database",
          "index people_age_idx: in the database (on people age desc), but not declared",
        ]);
      }),
    ),
  );
});
