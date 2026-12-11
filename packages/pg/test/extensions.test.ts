import { citext } from "@electric-sql/pglite/contrib/citext";
import { cube } from "@electric-sql/pglite/contrib/cube";
import { earthdistance } from "@electric-sql/pglite/contrib/earthdistance";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { Database, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Extension, Extensions, Migrator, Postgis } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PgliteClient.layer({ extensions: { citext, cube, earthdistance } })),
    ),
  );

describe("Extensions", () => {
  it("are typed by their SQL names", () => {
    expectTypeOf(Extensions.uuidOssp.name).toEqualTypeOf<"uuid-ossp">();
    expect(Extensions.uuidOssp.name).toBe("uuid-ossp");
    expectTypeOf(Extensions.vector).toEqualTypeOf<Extension.Extension<"vector">>();
    expectTypeOf(Postgis.extension.name).toEqualTypeOf<"postgis">();
  });

  it("cover every extension once", () => {
    const names = Object.values(Extensions).map((extension) => extension.name);
    expect(new Set(names).size).toBe(names.length);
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

  it("carry their column types and functions as members", () => {
    expect(Postgis.extension.point).toBe(Postgis.point);
    expect(Postgis.extension.dwithin).toBe(Postgis.dwithin);
    const moved = Postgis.extension.with({ schema: "extensions" });
    expectTypeOf(moved).toEqualTypeOf<typeof Postgis.extension>();
    expect(moved.dwithin).toBe(Postgis.dwithin);
    // A column of the moved extension depends on it, not on the original.
    const places = Table.make("places", { at: moved.point(4326) });
    expect(Table.meta(places).columns.at.config.dependsOn).toEqual([moved]);
    expectTypeOf<Table.Requirements<typeof places>>().toEqualTypeOf<"postgis">();

    const mine = Extension.make("mine", {
      members: (extension) => ({ thing: () => extension.type("thing", Schema.String) }),
    });
    expectTypeOf(mine.thing).toBeFunction();
    expect(mine.with({ version: "2" }).thing).toBeTypeOf("function");
  });

  it("are created after, and dropped before, what they depend on", () =>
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
        const [row] = yield* sql.unsafe<{ d: number }>(
          `SELECT round(earth_distance(ll_to_earth(0, 0), ll_to_earth(0, 1))) AS d`,
        ).withoutTransform;
        expect(Number(row!.d)).toBeGreaterThan(111000);
        expect(Number(row!.d)).toBeLessThan(111400);

        const dropped = yield* Migrator.apply(
          Database.make("app", SchemaObject.raw("noop", { create: [], drop: [] })),
        );
        expect(dropped.statements).toEqual([
          `DROP EXTENSION IF EXISTS "earthdistance"`,
          `DROP EXTENSION IF EXISTS "cube"`,
        ]);
      }),
    ));

  it("give columns of their types, required of the database", () => {
    const users = Table.make("users", {
      email: Extensions.citext.type("citext", Schema.String),
    });
    expectTypeOf<Table.Requirements<typeof users>>().toEqualTypeOf<"citext">();
    Database.make("app", Extensions.citext, users);
    // @ts-expect-error: users needs citext
    Database.make("app", users);
  });
});
