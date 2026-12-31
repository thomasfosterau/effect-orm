/**
 * Dialect-only JSON functions: `Pg.Json` (containment, key existence,
 * SQL/JSON path, `||`, `jsonb_strip_nulls`, the `json` type) on PGlite and
 * Postgres, and `Sqlite.Json` (`json_patch`, `json_valid`) on SQLite.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { Client, Database, eq, Json, not, Table } from "@thomasfosterau/effect-orm";
import type { Predicate } from "@thomasfosterau/effect-orm/Expr";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import { type Env, type Harness, setup, test as registerTest, plain } from "../harness.ts";

const Item = Schema.Struct({
  sku: Schema.String,
  tags: Schema.Array(Schema.String),
  price: Schema.Finite,
  dims: Schema.optionalKey(Schema.Struct({ w: Schema.Finite, h: Schema.Finite })),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const rows = [
  { sku: "a", tags: ["red", "sale"], price: 5, dims: { w: 1, h: 2 } },
  { sku: "b", tags: ["blue"], price: 50, note: null },
  { sku: "c", tags: [], price: 20, note: "fragile" },
] as const;

export const postgresJson = (h: Harness) => {
  const items = Table.make("items", {
    id: Pg.Column.integer().autoIncrement(),
    doc: Pg.Column.jsonb(Item),
    raw: Pg.Column.json(Item).nullable(),
  });
  const db = Database.make("pgjson", { items });
  type Db = Client.Client<typeof db>;
  const test = <A, E>(name: string, transform: (c: Db) => Effect.Effect<A, E, Env>) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        const client: Db = yield* setup(h, db);
        yield* client.insert(items).values(rows.map((doc) => ({ doc, raw: doc })));
        return yield* transform(client);
      }),
    );
  const skus = (client: Db, where: Predicate<"items">) =>
    client
      .select({ sku: Json.value(items.doc, "sku") })
      .from(items)
      .where(where)
      .orderBy(items.id);

  describe("Pg.Json", () => {
    test("contains / containedBy", (client) =>
      Effect.gen(function* () {
        expect(yield* skus(client, Pg.Json.contains(items.doc, { tags: ["sale"] }))).toEqual([
          { sku: "a" },
        ]);
        expect(yield* skus(client, Pg.Json.contains(items.doc, { dims: { w: 1 } }))).toEqual([
          { sku: "a" },
        ]);
        expect(
          yield* skus(
            client,
            Pg.Json.containedBy(items.doc, {
              sku: "b",
              tags: ["blue", "green"],
              price: 50,
              note: null,
            }),
          ),
        ).toEqual([{ sku: "b" }]);
      }));

    test("hasKey / hasAnyKey / hasAllKeys", (client) =>
      Effect.gen(function* () {
        expect(yield* skus(client, Pg.Json.hasKey(items.doc, "dims"))).toEqual([{ sku: "a" }]);
        expect(yield* skus(client, Pg.Json.hasKey(Json.get(items.doc, "tags"), "blue"))).toEqual([
          { sku: "b" },
        ]);
        expect(yield* skus(client, Pg.Json.hasAnyKey(items.doc, ["dims", "note"]))).toEqual([
          { sku: "a" },
          { sku: "b" },
          { sku: "c" },
        ]);
        expect(yield* skus(client, not(Pg.Json.hasAllKeys(items.doc, ["sku", "note"])))).toEqual([
          { sku: "a" },
        ]);
      }));

    test("SQL/JSON path with bound variables", (client) =>
      Effect.gen(function* () {
        expect(
          yield* skus(
            client,
            Pg.Json.pathExists(items.doc, "$.tags[*] ? (@ == $tag)", { tag: "blue" }),
          ),
        ).toEqual([{ sku: "b" }]);
        expect(
          yield* skus(client, Pg.Json.pathMatch(items.doc, "$.price > $min", { min: 10 })),
        ).toEqual([{ sku: "b" }, { sku: "c" }]);
        const found = yield* client
          .select({
            tags: Pg.Json.pathQuery(items.doc, "$.tags[*]", Schema.String),
            first: Pg.Json.pathQueryFirst(items.doc, "$.dims.w", Schema.Finite),
          })
          .from(items)
          .orderBy(items.id);
        expect(plain(found)).toEqual([
          { tags: ["red", "sale"], first: 1 },
          { tags: ["blue"], first: null },
          { tags: [], first: null },
        ]);
      }));

    test("merge and stripNulls", (client) =>
      Effect.gen(function* () {
        yield* client
          .update(items)
          .set({ doc: Pg.Json.merge(items.doc, { price: 7, note: "x" }) })
          .where(eq(Json.value(items.doc, "sku"), "a"));
        yield* client
          .update(items)
          .set({ doc: Pg.Json.stripNulls(items.doc) })
          .all();
        const docs = yield* client.select({ doc: items.doc }).from(items).orderBy(items.id);
        expect(docs.map((doc) => doc.doc)).toEqual([
          { ...rows[0], price: 7, note: "x" },
          { sku: "b", tags: ["blue"], price: 50 },
          rows[2],
        ]);
      }));

    test("the portable functions work on the json type too", (client) =>
      Effect.gen(function* () {
        yield* client
          .update(items)
          .set({ raw: Json.append(Json.set(items.raw, ["price"], 1), ["tags"], "new") })
          .where(eq(Json.value(items.raw, "sku"), "c"));
        const tag = Json.elements(Json.get(items.raw, "tags"), "tag");
        const out = yield* client
          .select({
            sku: Json.value(items.raw, "sku"),
            tag: tag.value,
            kind: Json.typeOf(items.raw),
          })
          .from(items)
          .crossJoin(tag)
          .orderBy(items.id, tag.index);
        expect(plain(out)).toEqual([
          { sku: "a", tag: "red", kind: "object" },
          { sku: "a", tag: "sale", kind: "object" },
          { sku: "b", tag: "blue", kind: "object" },
          { sku: "c", tag: "new", kind: "object" },
        ]);
        const [c2] = yield* client
          .select({ raw: items.raw, price: Json.value(items.raw, "price") })
          .from(items)
          .where(eq(Json.value(items.raw, "sku"), "c"));
        expect(plain(c2)).toEqual({ raw: { ...rows[2], price: 1, tags: ["new"] }, price: 1 });
      }));
  });
};

export const sqliteJson = (h: Harness) => {
  const items = Table.make("items", {
    id: Sqlite.Column.integer().autoIncrement(),
    doc: Sqlite.Column.json(Item),
  });
  const db = Database.make("sqlitejson", { items });
  type Db = Client.Client<typeof db>;
  const test = <A, E>(name: string, transform: (c: Db) => Effect.Effect<A, E, Env>) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        const client: Db = yield* setup(h, db);
        yield* client.insert(items).values(rows.map((doc) => ({ doc })));
        return yield* transform(client);
      }),
    );

  describe("Sqlite.Json", () => {
    test("patch merges deeply and removes keys with null", (client) =>
      Effect.gen(function* () {
        yield* client
          .update(items)
          .set({ doc: Sqlite.Json.patch(items.doc, { dims: { h: 9 }, note: "new" }) })
          .where(eq(Json.value(items.doc, "sku"), "a"));
        yield* client
          .update(items)
          .set({ doc: Sqlite.Json.patch(items.doc, { note: null }) })
          .where(eq(Json.value(items.doc, "sku"), "c"));
        const docs = yield* client
          .select({ doc: items.doc, ok: Sqlite.Json.valid(items.doc) })
          .from(items)
          .orderBy(items.id);
        expect(docs).toEqual([
          { doc: { ...rows[0], dims: { w: 1, h: 9 }, note: "new" }, ok: true },
          { doc: rows[1], ok: true },
          { doc: { sku: "c", tags: [], price: 20 }, ok: true },
        ]);
      }));
  });
};
