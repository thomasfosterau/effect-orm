import { citext } from "@electric-sql/pglite/contrib/citext";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { Database, Index, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Column, Extension, Migrator, Postgis } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(PgliteClient.layer({ extensions: { citext, pg_trgm } }))),
  );

const postgis = Extension.make("postgis");
const ci = Extension.make("citext");
const trgm = Extension.make("pg_trgm");
const pgvector = Extension.make("vector");

const places = Table.make("places", {
  id: Column.integer().autoIncrement(),
  at: Postgis.point(4326).nullable(),
  tags: ci.type("citext", Schema.String).array(),
});

describe("extension requirements", () => {
  it("collects a table's requirements from its columns", () => {
    expectTypeOf<Table.Requirements<typeof places>>().toEqualTypeOf<"postgis" | "citext">();
    const plain = Table.make("plain", { id: Column.integer() });
    expectTypeOf<Table.Requirements<typeof plain>>().toEqualTypeOf<never>();
    // A raw schema object provides nothing, so it adds no requirement.
    const rawVector = SchemaObject.raw("vector", { create: [], drop: [] });
    const a = Table.make("a", { v: Column.vector({ dimensions: 3, extension: rawVector }) });
    expectTypeOf<Table.Requirements<typeof a>>().toEqualTypeOf<never>();
    const b = Table.make("b", { v: Column.vector({ dimensions: 3, extension: pgvector }) });
    expectTypeOf<Table.Requirements<typeof b>>().toEqualTypeOf<"vector">();
  });

  it("rejects a database that doesn't declare what its tables need", () => {
    Database.make("app", { postgis, ci, places });
    // Any extension object with the same name will do.
    Database.make("app", { postgis: Postgis.extension, ci, places });
    // @ts-expect-error: places needs postgis and citext
    Database.make("app", { places });
    // @ts-expect-error: places needs citext
    Database.make("app", { postgis, places });

    expectTypeOf<
      Database.Uncovered<{ postgis: typeof postgis; places: typeof places }>
    >().toEqualTypeOf<`Table "places" needs extension "citext". Declare it in the database: Database.make(name, { citext: Extension.make("citext"), ... }).`>();
    expectTypeOf<
      Database.Covered<{ postgis: typeof postgis; ci: typeof ci; places: typeof places }>
    >().toEqualTypeOf<unknown>();
  });

  it("checks needs added with Table.requires, and creates them first", () =>
    run(
      Effect.gen(function* () {
        const notes = Table.requires(
          Table.make("notes", {
            id: Column.integer().autoIncrement(),
            title: Column.text().defaultSql("'untitled'"),
          }),
          trgm,
        );
        expectTypeOf<Table.Requirements<typeof notes>>().toEqualTypeOf<"pg_trgm">();
        // @ts-expect-error: notes needs pg_trgm
        Database.make("app", { notes });

        const plan = yield* Migrator.plan(Database.make("app", { notes, trgm }));
        expect(plan.statements[0]).toBe(`CREATE EXTENSION IF NOT EXISTS "pg_trgm"`);
        expect(plan.statements[1]).toMatch(/^CREATE TABLE "notes"/);
      }),
    ));

  it("checks an index's needs, and creates them before the index", () =>
    run(
      Effect.gen(function* () {
        const notes = Table.make("notes", {
          id: Column.integer().autoIncrement(),
          title: Column.text(),
        });
        const byTitle = Index.make(
          "notes_title_trgm_idx",
          notes,
          [Index.key(notes.title).op("gin_trgm_ops")],
          {
            using: "gin",
            requires: [trgm],
          },
        );
        // @ts-expect-error: the index needs pg_trgm
        Database.make("app", { notes, byTitle });
        expectTypeOf<
          Database.Uncovered<{ notes: typeof notes; byTitle: typeof byTitle }>
        >().toEqualTypeOf<`"byTitle" needs extension "pg_trgm". Declare it in the database: Database.make(name, { pg_trgm: Extension.make("pg_trgm"), ... }).`>();

        // Declared after the index, still created before it.
        const app = Database.make("app", { notes, byTitle, trgm });
        const plan = yield* Migrator.apply(app);
        expect(plan.statements.findIndex((s) => s.startsWith("CREATE EXTENSION"))).toBeLessThan(
          plan.statements.findIndex((s) => s.startsWith("CREATE INDEX")),
        );
      }),
    ));

  it("checks every version of a version chain", () => {
    const v1 = Database.make("app", { postgis, ci, places });
    // @ts-expect-error: the next version drops postgis while places still needs it
    Database.add(v1, { ci, places }, () => Effect.void);
  });
});
