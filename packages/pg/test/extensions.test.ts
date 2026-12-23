import * as Array from "effect/Array";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { cube } from "@electric-sql/pglite/contrib/cube";
import { earthdistance } from "@electric-sql/pglite/contrib/earthdistance";
import { hstore } from "@electric-sql/pglite/contrib/hstore";
import { isn } from "@electric-sql/pglite/contrib/isn";
import { lo } from "@electric-sql/pglite/contrib/lo";
import { ltree } from "@electric-sql/pglite/contrib/ltree";
import { seg } from "@electric-sql/pglite/contrib/seg";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Database, eq, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Column, Extension, Extensions, Migrator, Pgvector, Postgis } from "../src/index.ts";
import * as Record from "effect/Record";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(
    Effect.provide(
      TestPglite.layer({
        extensions: { citext, cube, earthdistance, hstore, isn, lo, ltree, seg },
      }),
    ),
  );

describe("Extensions", () => {
  it("are typed by their SQL names", () => {
    expectTypeOf(Extensions.uuidOssp.name).toEqualTypeOf<"uuid-ossp">();
    expect(Extensions.uuidOssp.name).toBe("uuid-ossp");
    expectTypeOf(Pgvector.extension).toEqualTypeOf<Extension.Extension<"vector">>();
    expectTypeOf(Postgis.extension.name).toEqualTypeOf<"postgis">();
  });

  it("cover every extension once", () => {
    const names = Record.values(Extensions).map((extension) => extension.name);
    expect(Array.dedupe(names)).toEqual(names);
    expect(names).toEqual(expect.arrayContaining(["pg_trgm", "plpgsql", "postgres_fdw"]));
    expectTypeOf(Extensions.hstorePlpython3u).toEqualTypeOf<
      Extension.Extension<"hstore_plpython3u", "hstore" | "plpython3u">
    >();
    // @ts-expect-error: hstore_plperl needs hstore and plperl
    Database.make("app", Extensions.hstorePlperl, Extensions.plperl);
  });

  it("require what they depend on of the database", () => {
    Database.make("app", Postgis.extension, Extensions.postgisTopology);
    // @ts-expect-error: postgis_topology needs postgis
    Database.make("app", Extensions.postgisTopology);
    // @ts-expect-error: earthdistance needs cube
    Database.make("app", { earthdistance: Extensions.earthdistance });

    const custom = Extension.make("my_ext", { requires: [Extensions.citext, Extensions.cube] });
    expectTypeOf(custom).toEqualTypeOf<Extension.Extension<"my_ext", "citext" | "cube">>();
  });

  it("keep their name and dependencies through with(...)", () => {
    const moved = Extensions.earthdistance.with({ schema: "extensions" });
    expectTypeOf(moved).toEqualTypeOf<Extension.Extension<"earthdistance", "cube">>();
    expect(moved.name).toBe("earthdistance");
    expect(moved.requires).toEqual([Extensions.cube]);
    expect(Extensions.earthdistance.requires).toEqual([Extensions.cube]);
  });

  it("keep their functions on their module, not on the extension", () => {
    expect("point" in Postgis.extension).toBe(false);
    expect(Column.geometryPoint).toBe(Postgis.point);
    // A column depends on the extension by name, so a moved one covers it.
    const moved = Postgis.extension.with({ schema: "extensions" });
    const places = Table.make("places", { at: Column.geometryPoint(4326) });
    Database.make("app", moved, places);
  });

  it.effect("are created after, and dropped before, what they depend on", () =>
    run(
      Effect.gen(function* () {
        const created = yield* Migrator.apply(
          Database.make("app", Extensions.earthdistance, Extensions.cube),
        );
        expect(created.statements).toEqual([
          `CREATE EXTENSION IF NOT EXISTS "cube"`,
          `CREATE EXTENSION IF NOT EXISTS "earthdistance"`,
        ]);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql.unsafe<{ d: number | string }>(
          `SELECT round(earth_distance(ll_to_earth(0, 0), ll_to_earth(0, 1))) AS d`,
        ).withoutTransform;
        assert.isDefined(row);
        expect(Number(row.d)).toBeGreaterThan(111000);
        expect(Number(row.d)).toBeLessThan(111400);

        const dropped = yield* Migrator.apply(
          Database.make("app", SchemaObject.raw("noop", { create: [], drop: [] })),
        );
        expect(dropped.statements).toEqual([
          `DROP EXTENSION IF EXISTS "earthdistance"`,
          `DROP EXTENSION IF EXISTS "cube"`,
        ]);
      }),
    ),
  );

  it("give columns of their types, required of the database", () => {
    const users = Table.make("users", {
      email: Extensions.citext.type("citext", Schema.String),
    });
    expectTypeOf<Table.Requirements<typeof users>>().toEqualTypeOf<"citext">();
    Database.make("app", Extensions.citext, users);
    // @ts-expect-error: users needs citext
    Database.make("app", users);
  });

  it.effect("round-trip the column types on Column", () =>
    run(
      Effect.gen(function* () {
        const things = Table.make("things", {
          id: Column.integer().autoIncrement(),
          email: Column.citext(),
          attrs: Column.hstore(),
          path: Column.ltree(),
          box: Column.cube(),
          range: Column.seg(),
          book: Column.isn("isbn13"),
          blob: Column.lo().nullable(),
        });
        const app = Database.make(
          "app",
          Extensions.citext,
          Extensions.hstore,
          Extensions.ltree,
          Extensions.cube,
          Extensions.seg,
          Extensions.isn,
          Extensions.lo,
          things,
        );
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const attrs = {
          plain: Option.some("1"),
          'quo"te': Option.some('back\\slash "x"'),
          none: Option.none(),
        };
        yield* db.insert(things).values({
          email: "Ada@Example.com",
          attrs,
          path: "top.science.physics",
          box: "(1, 2),(3, 4)",
          range: "1.5 .. 2",
          book: "978-0-13-468599-1",
          blob: Option.none(),
        });
        const row = yield* db
          .select()
          .from(things)
          .where(eq(things.email, "ada@example.com"))
          .one();
        expect(row.attrs).toEqual(attrs);
        expect(row.path).toBe("top.science.physics");
        expect(row.box).toBe("(1, 2),(3, 4)");
        expect(row.range).toBe("1.5 .. 2");
        expect(row.book).toBe("978-0-13-468599-1");
        expect(row.blob).toEqual(Option.none());
      }),
    ),
  );
});
