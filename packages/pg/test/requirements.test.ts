import { citext } from "@electric-sql/pglite/contrib/citext";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Database, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Extensions, Migrator, Pgvector, Postgis } from "../src/index.ts";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer({ extensions: { citext, pg_trgm } })));

const postgis = Postgis.extension;
const ci = Extensions.citext;
const trgm = Extensions.pgTrgm;
const pgvector = Pgvector.extension;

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
    // Extension column types on Column require their extension.
    const firstTable = Table.make("b", {
      v: Column.vector({ dimensions: 3 }),
      w: Pgvector.vector(3),
      moved: Column.vector({ dimensions: 3, extension: pgvector.with({ schema: "x" }) }),
    });
    expectTypeOf<Table.Requirements<typeof firstTable>>().toEqualTypeOf<"vector">();
    const secondTable = Table.make("c", {
      a: Column.citext(),
      b: Column.hstore(),
      c: Column.ltree(),
      d: Column.cube(),
      e: Column.seg(),
      f: Column.isn("isbn13"),
      g: Column.lo(),
      h: Column.geometry("Polygon", 4326),
      i: Column.geometryPoint(),
    });
    expectTypeOf<Table.Requirements<typeof secondTable>>().toEqualTypeOf<
      "citext" | "hstore" | "ltree" | "cube" | "seg" | "isn" | "lo" | "postgis"
    >();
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
    >().toEqualTypeOf<`Table "places" needs extension "citext". Declare the extension in the same Database.make.`>();
    expectTypeOf<
      Database.Covered<{ postgis: typeof postgis; ci: typeof ci; places: typeof places }>
    >().toEqualTypeOf<unknown>();
  });

  it.effect("checks needs added with Table.requires, and creates them first", () =>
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
    ),
  );

  it.effect("checks an index's needs, and creates them before the index", () =>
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
        >().toEqualTypeOf<`"byTitle" needs extension "pg_trgm". Declare the extension in the same Database.make.`>();

        // Declared after the index, still created before it.
        const app = Database.make("app", { notes, byTitle, trgm });
        const plan = yield* Migrator.apply(app);
        expect(
          plan.statements.findIndex((statement) => statement.startsWith("CREATE EXTENSION")),
        ).toBeLessThan(
          plan.statements.findIndex((statement) => statement.startsWith("CREATE INDEX")),
        );
      }),
    ),
  );

  it("checks every version of a version chain", () => {
    const v1 = Database.make("app", { postgis, ci, places });
    // @ts-expect-error: the next version drops postgis while places still needs it
    Database.add(v1, { ci, places }, () => Effect.void);
    expectTypeOf(Database.add(v1, { postgis, ci, places }, () => Effect.void)).not.toBeNever();
  });
});

describe("variadic Database.make and groups", () => {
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

  it("declares objects by their own names, singly or in groups", () => {
    const search = Database.group(trgm, notes, byTitle);
    const geo = Database.group(postgis, ci, places);
    const app = Database.make("app", search, geo);
    expectTypeOf<Database.TableNames<typeof app>>().toEqualTypeOf<"notes" | "places">();
    expectTypeOf<NonNullable<(typeof app.tables)["notes"]>>().toEqualTypeOf<
      typeof notes | typeof places
    >();
    expect(Array.sort(Record.keys(app.tables), Order.String)).toEqual(["notes", "places"]);
    expect(Array.sort(Record.keys(app.objects), Order.String)).toEqual([
      "extension:citext",
      "extension:pg_trgm",
      "extension:postgis",
      "index:notes_title_trgm_idx",
      "notes",
      "places",
    ]);
    const empty = Database.make("empty");
    expectTypeOf<Database.TableNames<typeof empty>>().toEqualTypeOf<never>();
  });

  it.effect("routes queries by the tables a variadic database declares", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("app", notes);
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(notes).values({ title: "hello" });
        expect(yield* db.select({ title: notes.title }).from(notes)).toEqual([{ title: "hello" }]);
        // @ts-expect-error: places is not part of app
        expectTypeOf(db.insert.bind(db)).toBeCallableWith(places);
      }),
    ),
  );

  it("rejects the argument that needs an undeclared extension", () => {
    Database.make("app", postgis, ci, places);
    // @ts-expect-error: places needs postgis
    Database.make("app", ci, places);
    // @ts-expect-error: the group's index needs pg_trgm
    Database.make("app", Database.group(notes, byTitle));
    // An extension in another group counts.
    Database.make("app", Database.group(notes, byTitle), Database.group(trgm));

    type Checked = Database.CheckItems<readonly [typeof ci, typeof places]>;
    expectTypeOf<Checked[1]>().toEqualTypeOf<
      typeof places &
        `Table "places" needs extension "postgis". Declare the extension in the same Database.make.`
    >();
  });

  it("refuses an object declared twice", () => {
    expect(() => Database.make("app", notes, Database.group(notes))).toThrow(/declared twice/);
  });

  it.effect("migrates a variadic database, and chains versions", () =>
    run(
      Effect.gen(function* () {
        const v1 = Database.make("app", notes);
        const v2 = Database.add(v1, Database.make("app", trgm, notes, byTitle), () => Effect.void);
        const plan = yield* Migrator.apply(v2);
        expect(plan.statements.some((statement) => statement.startsWith("CREATE INDEX"))).toBe(
          true,
        );
        expect(() => Database.add(v1, Database.make("other", notes), () => Effect.void)).toThrow(
          /not a version of/,
        );
      }),
    ),
  );
});
