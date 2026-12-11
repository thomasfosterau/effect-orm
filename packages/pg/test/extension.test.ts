import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { Database, Index, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Catalog, Column, Extension, Migrator, PgSchema } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(PgliteClient.layer({ extensions: { citext, pg_trgm } }))),
  );

const installed = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql
    .unsafe<{ name: string; schema: string }>(
      `SELECT e.extname AS name, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname <> 'plpgsql' ORDER BY 1`,
    )
    .withoutTransform.pipe(Effect.map((rows) => rows.map((r) => `${r.name}@${r.schema}`))),
);

const ci = Extension.make("citext");
const docs = Table.make("docs", {
  id: Column.integer().autoIncrement(),
  email: ci.type("citext", Schema.String),
});

describe("Postgres extensions", () => {
  it("creates an extension before the columns that use it, without declaring it", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(Database.make("app", { docs }));
        expect(plan.statements[0]).toBe(`CREATE EXTENSION IF NOT EXISTS "citext"`);
        expect(plan.statements[1]).toMatch(/^CREATE TABLE "docs"/);
        expect(yield* installed).toEqual(["citext@public"]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`INSERT INTO "docs" ("email") VALUES ('Ada@Example.com')`);
        const found = yield* sql.unsafe(`SELECT 1 FROM "docs" WHERE "email" = 'ada@example.com'`);
        expect(found).toHaveLength(1);
        expect(yield* Catalog.verify(Database.make("app", { docs }))).toEqual({
          differences: [],
          unchecked: [],
        });
        expect((yield* Catalog.verify(Database.make("app", {}))).differences).toEqual([
          "table docs: in the database, but not declared",
          "extension citext: in the database (public), but not declared",
        ]);
      }),
    ));

  it("moves an extension in place, and drops it once nothing declares it", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE SCHEMA "extensions"`);
        const trgm = (options?: Extension.ExtensionOptions) =>
          Database.make("app", { trgm: Extension.make("pg_trgm", options) });

        yield* Migrator.apply(trgm());
        const moved = yield* Migrator.apply(trgm({ schema: "extensions" }));
        expect(moved.statements).toEqual([`ALTER EXTENSION "pg_trgm" SET SCHEMA "extensions"`]);
        expect(yield* installed).toEqual(["pg_trgm@extensions"]);

        const refused = yield* Effect.flip(Migrator.apply(trgm()));
        expect(refused._tag).toBe("UnsupportedChangeError");

        const dropped = yield* Migrator.apply(
          Database.make("app", { other: SchemaObject.raw("noop", { create: [], drop: [] }) }),
        );
        expect(dropped.statements).toEqual([`DROP EXTENSION IF EXISTS "pg_trgm"`]);
        expect(yield* installed).toEqual([]);
      }),
    ));

  it("updates an extension's version in place", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(
          Database.make("app", { trgm: Extension.make("pg_trgm", { version: "1.6" }) }),
        );
        expect(plan.statements).toEqual([`CREATE EXTENSION IF NOT EXISTS "pg_trgm" VERSION '1.6'`]);
        yield* Migrator.apply(
          Database.make("app", { trgm: Extension.make("pg_trgm", { version: "1.6" }) }),
        );
        const updated = yield* Migrator.plan(
          Database.make("app", { trgm: Extension.make("pg_trgm") }),
        );
        expect(updated.statements).toEqual([`ALTER EXTENSION "pg_trgm" UPDATE`]);
      }),
    ));

  it("verifies schemas, index methods, operator classes, generated columns and materialized views", () =>
    run(
      Effect.gen(function* () {
        const core = PgSchema.make("core");
        const trgm = Extension.make("pg_trgm");
        const notes = core.table("notes", {
          id: Column.integer().autoIncrement().primaryKey(),
          title: Column.text(),
          slug: Column.text().nullable().generatedAlwaysAs("lower(title)"),
          published: Column.integer().nullable(),
        });
        const titles = core.materializedView("note_titles", (q) =>
          q.select({ id: notes.id, title: notes.title }).from(notes),
        );
        const app = Database.make("app", {
          trgm,
          notes,
          titles,
          byTitle: Index.make(
            "notes_title_trgm_idx",
            notes,
            [Index.key(notes.title).op("gin_trgm_ops")],
            {
              using: "gin",
            },
          ),
          recent: Index.make("notes_published_idx", notes, [
            Index.key(notes.published).desc().nullsLast(),
            notes.id,
          ]),
        });
        yield* Migrator.apply(app);
        expect(yield* Catalog.verify(app)).toEqual({
          differences: [],
          unchecked: [
            "generated columns (core.notes.slug): expressions are not compared",
            "views (core.note_titles): bodies are not compared",
          ],
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP INDEX "core"."notes_published_idx"`);
        yield* sql.unsafe(
          `CREATE INDEX "notes_published_idx" ON "core"."notes" ("published" DESC, "id")`,
        );
        expect((yield* Catalog.verify(app)).differences).toEqual([
          "index core.notes_published_idx: declared on core.notes published desc nulls last,id, but the database has on core.notes published desc,id",
        ]);
      }),
    ));
});
