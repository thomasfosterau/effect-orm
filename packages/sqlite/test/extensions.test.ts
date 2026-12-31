import * as Array from "effect/Array";
import { plain as plainValues } from "./plain.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import { and, Client, Database, eq, sql, Table } from "@thomasfosterau/effect-orm";
import {
  Column,
  Extension,
  Extensions,
  Geopoly,
  MathFunctions,
  Migrator,
  Rtree,
  SqliteVec,
} from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
  extensions: Parameters<typeof layer>[0]["extensions"] = [],
) => effect.pipe(Effect.provide(layer({ filename: ":memory:", extensions })));

describe("R*Tree", () => {
  const boxes = Rtree.table(
    "boxes",
    {
      id: Column.integer().autoIncrement(),
      minX: Column.real().named("min_x"),
      maxX: Column.real().named("max_x"),
      minY: Column.real().named("min_y"),
      maxY: Column.real().named("max_y"),
      label: Column.text(),
    },
    { auxiliary: ["label"] },
  );
  const app = Database.make("app", Rtree.extension, boxes);

  it.effect("creates the table and queries boxes", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(app);
        expect(plan.statements).toContain(
          `CREATE VIRTUAL TABLE "boxes" USING rtree("id", "min_x", "max_x", "min_y", "max_y", +"label")`,
        );
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(boxes).values([
          { minX: 0, maxX: 2, minY: 0, maxY: 2, label: "small" },
          { minX: 5, maxX: 20, minY: 5, maxY: 20, label: "big" },
        ]);
        const hit = yield* db
          .select({ label: boxes.label })
          .from(boxes)
          .where(Rtree.overlaps(boxes, { minX: 1, maxX: 6, minY: 1, maxY: 6 }))
          .orderBy(boxes.id);
        expect(hit).toEqual([{ label: "small" }, { label: "big" }]);
        const inside = yield* db
          .select({ label: boxes.label })
          .from(boxes)
          .where(Rtree.within(boxes, { minX: -1, maxX: 3, minY: -1, maxY: 3 }));
        expect(inside).toEqual([{ label: "small" }]);
        const around = yield* db
          .select({ label: boxes.label })
          .from(boxes)
          .where(Rtree.contains(boxes, { minX: 6, maxX: 7, minY: 6, maxY: 7 }));
        expect(around).toEqual([{ label: "big" }]);
      }),
    ),
  );

  it.effect("keeps rows when the table changes", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(boxes).values({ id: 3, minX: 0, maxX: 1, minY: 0, maxY: 1, label: "x" });
        const boxes2 = Rtree.table(
          "boxes",
          {
            id: Column.integer().autoIncrement(),
            minX: Column.real().named("min_x"),
            maxX: Column.real().named("max_x"),
            minY: Column.real().named("min_y"),
            maxY: Column.real().named("max_y"),
            label: Column.text(),
            color: Column.text().nullable(),
          },
          { auxiliary: ["label", "color"] },
        );
        const app2 = Database.make("app", Rtree.extension, boxes2);
        yield* Migrator.apply(app2);
        const db2 = yield* Client.make(app2);
        expect(
          plainValues(
            yield* db2
              .select({ id: boxes2.id, label: boxes2.label, color: boxes2.color })
              .from(boxes2),
          ),
        ).toEqual([{ id: 3, label: "x", color: null }]);
      }),
    ),
  );

  it("checks its columns", () => {
    expect(() => Rtree.table("bad", { id: Column.integer(), x: Column.real() })).toThrow(
      /min\/max column pairs/,
    );
  });
});

describe("Geopoly", () => {
  const zones = Geopoly.table("zones", { name: Column.text() });
  const app = Database.make("app", Geopoly.extension, zones);

  it.effect("stores and queries polygons", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(zones).values([
          {
            name: "square",
            shape: [
              [0, 0],
              [10, 0],
              [10, 10],
              [0, 10],
            ],
          },
          {
            name: "far",
            shape: [
              [100, 100],
              [101, 100],
              [101, 101],
            ],
          },
        ]);
        const rows = yield* db
          .select({ name: zones.name, shape: zones.shape, area: Geopoly.area(zones.shape) })
          .from(zones)
          .where(Geopoly.containsPoint(zones.shape, 5, 5));
        expect(plainValues(rows)).toEqual([
          {
            name: "square",
            shape: [
              [0, 0],
              [10, 0],
              [10, 10],
              [0, 10],
              [0, 0],
            ],
            area: 100,
          },
        ]);
        const overlapping = yield* db
          .select({ name: zones.name, box: Geopoly.bbox(zones.shape) })
          .from(zones)
          .where(
            Geopoly.overlap(zones.shape, [
              [9, 9],
              [12, 9],
              [12, 12],
            ]),
          );
        expect(overlapping.map((result) => result.name)).toEqual(["square"]);
        const [hex] = yield* db
          .select({
            p: Geopoly.regular(0, 0, 1, 6),
            svg: Geopoly.svg(
              [
                [0, 0],
                [1, 0],
                [1, 1],
              ],
              "fill=red",
            ),
          })
          .from(zones)
          .limit(1);
        assert.isDefined(hex);
        expect(yield* Effect.fromOption(hex.p)).toHaveLength(7);
        expect(yield* Effect.fromOption(hex.svg)).toContain("<polyline");
        const [group] = yield* db.select({ box: Geopoly.groupBbox(zones.shape) }).from(zones);
        assert.isDefined(group);
        expect((yield* Effect.fromOption(group.box))[0]).toEqual([0, 0]);
      }),
    ),
  );
});

describe("math functions", () => {
  it.effect("are typed calls", () =>
    run(
      Effect.gen(function* () {
        const table = Table.make("nums", { x: Column.real(), y: Column.real().nullable() });
        const app = Database.make("app", MathFunctions.extension, table);
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(table).values([
          { x: 4, y: Option.none() },
          { x: -1, y: 2 },
        ]);
        const rows = yield* db
          .select({
            sqrt: MathFunctions.sqrt(table.x),
            pow: MathFunctions.pow(table.x, 2),
            floor: MathFunctions.floor(MathFunctions.pi()),
            atan2: MathFunctions.atan2(1, 1),
            y: MathFunctions.ceil(table.y),
            log: MathFunctions.log(2, 8),
          })
          .from(table)
          .orderBy(table.x);
        expect(plainValues(rows)).toEqual([
          { sqrt: null, pow: 1, floor: 3, atan2: Math.PI / 4, y: 2, log: 3 },
          { sqrt: 2, pow: 16, floor: 3, atan2: Math.PI / 4, y: null, log: 3 },
        ]);
      }),
    ),
  );
});

describe("sqlite-vec", () => {
  const items = SqliteVec.table(
    "items",
    {
      id: Column.integer().primaryKey(),
      embedding: SqliteVec.float32(3),
      kind: Column.text(),
      note: Column.text().nullable(),
    },
    { distanceMetric: { embedding: "cosine" }, auxiliary: ["note"] },
  );
  const plain = Table.make("plain", {
    id: Column.integer().autoIncrement(),
    v: SqliteVec.float32(3),
  });
  const app = Database.make("app", SqliteVec.extension, items, plain);

  it.effect("loads the extension with the layer, and runs KNN queries", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(app);
        expect(plan.statements).toContain(
          `CREATE VIRTUAL TABLE "items" USING vec0(id integer primary key, embedding float[3] distance_metric=cosine, kind text, +note text)`,
        );
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(items).values([
          { id: 1, embedding: [1, 0, 0], kind: "a", note: "x" },
          { id: 2, embedding: [0, 1, 0], kind: "a" },
          { id: 3, embedding: [0.9, 0.1, 0], kind: "b" },
        ]);
        const near = yield* db
          .select({ id: items.id, distance: SqliteVec.distance(items), embedding: items.embedding })
          .from(items)
          .where(SqliteVec.knn(items.embedding, [1, 0, 0], 2))
          .orderBy(SqliteVec.distance(items));
        expect(near.map((result) => result.id)).toEqual([1, 3]);
        expect(Array.getUnsafe(near, 0).embedding).toEqual([1, 0, 0]);
        const filtered = yield* db
          .select({ id: items.id })
          .from(items)
          .where(and(SqliteVec.knn(items.embedding, [1, 0, 0], 2), eq(items.kind, "a")))
          .orderBy(SqliteVec.distance(items));
        expect(filtered.map((result) => result.id)).toEqual([1, 2]);

        yield* db.insert(plain).values({ v: [3, 4, 0] });
        const [row] = yield* db
          .select({
            v: plain.v,
            l2: SqliteVec.distanceL2(plain.v, [0, 0, 0]),
            n: SqliteVec.normalize(plain.v),
            len: SqliteVec.length(plain.v),
            json: SqliteVec.toJson(plain.v),
            type: SqliteVec.type(plain.v),
            version: SqliteVec.version(),
          })
          .from(plain);
        assert.isDefined(row);
        expect(plainValues(row)).toMatchObject({
          v: [3, 4, 0],
          l2: 5,
          len: 3,
          json: "[3.000000,4.000000,0.000000]",
          type: "float32",
        });
        expect((yield* Effect.fromOption(row.n))[0]).toBeCloseTo(0.6);
        expect(row.version).toMatch(/^v0\./);
      }),
      [app],
    ),
  );

  it.effect("keeps rowids, partitions and integer metadata", () =>
    run(
      Effect.gen(function* () {
        const chunks = SqliteVec.table(
          "chunks",
          { userId: Column.integer(), page: Column.integer(), embedding: SqliteVec.float32(2) },
          { partitionKeys: ["userId"] },
        );
        const app2 = Database.make("app", SqliteVec.extension, chunks);
        yield* Migrator.apply(app2);
        const db = yield* Client.make(app2);
        yield* db.insert(chunks).values([
          { userId: 1, page: 1, embedding: [1, 0] },
          { userId: 1, page: 2, embedding: [0, 1] },
          { userId: 2, page: 1, embedding: [1, 0] },
        ]);
        const rows = yield* db
          .select({ id: chunks.rowid, page: chunks.page })
          .from(chunks)
          .where(
            and(
              SqliteVec.knn(chunks.embedding, [1, 0.1], 5),
              eq(chunks.userId, 1),
              eq(chunks.page, 2),
            ),
          );
        expect(rows).toEqual([{ id: 2, page: 2 }]);
      }),
      [SqliteVec.extension],
    ),
  );

  it.effect("is loaded by the migrator", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const client = yield* SqlClient.SqlClient;
        const rows = yield* client.unsafe<{ v: string }>("select vec_version() as v")
          .withoutTransform;
        expect(Array.getUnsafe(rows, 0).v).toMatch(/^v0\./);
      }),
    ),
  );

  it.effect("reports a missing library", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        run(Effect.void, [Extension.make("nope", { load: "/nonexistent/nope" })]),
      );
      assert(Exit.isFailure(exit));
      expect(Cause.pretty(exit.cause)).toMatch(/Failed to load extension/);
    }),
  );
});

describe("Extension", () => {
  it("collects extensions with the ones they need first", () => {
    const firstExtension = Extension.make("a", { load: "a" });
    const secondExtension = Extension.make("b", { load: "b", requires: [firstExtension] });
    const app = Database.make("app", secondExtension, firstExtension);
    expect(Extension.collect(app).map((anyExtension) => anyExtension.name)).toEqual(["a", "b"]);
    expect(Extension.collect(secondExtension).map((anyExtension) => anyExtension.name)).toEqual([
      "a",
      "b",
    ]);
    expect(secondExtension.with("other").library()).toEqual(Option.some({ path: "other" }));
    expect(Extensions.fts4.loadable).toBe(false);
  });

  it("is a type error to use a table without its extension", () => {
    const boxes = Rtree.table("b", {
      id: Column.integer(),
      a: Column.real(),
      b: Column.real(),
    });
    // @ts-expect-error the database doesn't declare R*Tree
    Database.make("app", boxes);
    expectTypeOf(Database.make("app", Rtree.extension, boxes)).not.toBeNever();
    const embeddings = Table.make("embeddings", {
      id: Column.integer().autoIncrement(),
      v: Column.vector(3),
      zone: Column.polygon(),
    });
    // @ts-expect-error needs sqlite-vec and geopoly
    Database.make("app", embeddings);
    // @ts-expect-error still needs geopoly
    Database.make("app", SqliteVec.extension, embeddings);
    Database.make("app", SqliteVec.extension, Geopoly.extension, embeddings);
    const extension = Extension.make("c", { requires: [Rtree.extension] });
    // @ts-expect-error c needs rtree
    Database.make("app", extension);
    void sql;
  });
});
