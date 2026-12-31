import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { asc, Client, Database, eq } from "@thomasfosterau/effect-orm";
import { Attach, Column, Json, Migrator, Table } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const Meta = Schema.Struct({
  title: Schema.String,
  tags: Schema.Array(Schema.String),
  stats: Schema.Struct({ views: Schema.Finite }),
});
const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  meta: Column.json(Meta),
});

describe("SQLite json_tree", () => {
  it.effect("walks every node of a document", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("x", { posts });
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db
          .insert(posts)
          .values({ id: 1, meta: { title: "hi", tags: ["a", "b"], stats: { views: 3 } } });
        const node = Json.tree(posts.meta, "node");
        const rows = yield* db
          .select({ key: node.key, path: node.fullkey, type: node.type, atom: node.atom })
          .from(posts)
          .crossJoin(node)
          .where(eq(posts.id, 1))
          .orderBy(asc(node.id));
        expect(plain(rows)).toEqual([
          { key: null, path: "$", type: "object", atom: null },
          { key: "title", path: "$.title", type: "text", atom: "hi" },
          { key: "tags", path: "$.tags", type: "array", atom: null },
          { key: 0, path: "$.tags[0]", type: "text", atom: "a" },
          { key: 1, path: "$.tags[1]", type: "text", atom: "b" },
          { key: "stats", path: "$.stats", type: "object", atom: null },
          { key: "views", path: "$.stats.views", type: "integer", atom: 3 },
        ]);
      }),
    ),
  );
});

describe("SQLite ATTACH DATABASE", () => {
  it.effect("queries tables of an attached database by schema name", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const archive = Attach.make("archive");
        const old = archive.table("posts", {
          id: Column.integer().primaryKey(),
          title: Column.text(),
        });
        yield* archive.attach(":memory:");
        expect((yield* Attach.list).map((data) => data.name)).toContain("archive");
        yield* sql.unsafe(
          `CREATE TABLE "archive"."posts" (id INTEGER PRIMARY KEY, title TEXT NOT NULL)`,
        );
        const db = yield* Client.make(Database.make("x", { old }));
        yield* db.insert(old).values({ id: 1, title: "kept" });
        expect(yield* db.select({ title: old.title }).from(old)).toEqual([{ title: "kept" }]);
        expect(db.select().from(old).toSQL().sql).toContain(`"archive"."posts"`);
        yield* archive.detach;
        expect((yield* Attach.list).map((data) => data.name)).not.toContain("archive");
        expect(() => Attach.make("main")).toThrow(/own schema name/);
      }),
    ),
  );
});
