import * as Option from "effect/Option";
import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Constraint, Database, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Pragma } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    SqlClient.SqlClient | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) =>
  effect.pipe(Effect.scoped, Effect.provide([layer({ filename: ":memory:" }), NodeServices.layer]));

const authors = Table.make("authors", { id: Column.integer().primaryKey() });
const posts = Table.make(
  "posts",
  {
    id: Column.integer().primaryKey(),
    author: Column.integer(),
    title: Column.text().default("untitled"),
  },
  (table) => [Constraint.foreignKey({ columns: [table.author], foreignColumns: [authors.id] })],
);
const byAuthor = Index.make("posts_by_author", posts, [posts.author]);
const app = Database.make("x", { authors, posts, byAuthor });

describe("SQLite pragmas", () => {
  it.effect("reads and sets connection pragmas and the user version", () =>
    run(
      Effect.gen(function* () {
        yield* Pragma.setForeignKeys(false);
        expect(yield* Pragma.foreignKeys).toBe(false);
        yield* Pragma.setForeignKeys(true);
        expect(yield* Pragma.foreignKeys).toBe(true);
        // An in-memory database keeps its memory journal.
        expect(yield* Pragma.setJournalMode("wal")).toBe("memory");
        expect(yield* Pragma.journalMode).toBe("memory");
        expect(yield* Pragma.userVersion).toBe(0);
        yield* Pragma.setUserVersion(7);
        expect(yield* Pragma.userVersion).toBe(7);
      }),
    ),
  );

  it.effect("describes tables, checks integrity and runs maintenance", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Migrator.apply(app);
        const info = yield* Pragma.tableInfo(posts);
        expect(info.map((columnInfo) => columnInfo.name)).toEqual(["id", "author", "title"]);
        expect(info[0]).toMatchObject({ primaryKey: 1, notNull: false });
        expect(plain(info[1])).toMatchObject({ notNull: true, defaultValue: null, primaryKey: 0 });
        expect(info[2]?.defaultValue).toEqual(Option.some("'untitled'"));

        expect(yield* Pragma.integrityCheck()).toEqual([]);
        expect(yield* Pragma.quickCheck).toEqual([]);

        yield* Pragma.setForeignKeys(false);
        yield* sql.unsafe(`INSERT INTO posts (id, author) VALUES (1, 99)`);
        expect(plain(yield* Pragma.foreignKeyCheck(posts))).toEqual([
          { table: "posts", rowid: 1, parent: "authors", fkid: 0 },
        ]);

        yield* Pragma.analyze(posts);
        yield* Pragma.analyze();
        yield* Pragma.reindex(byAuthor);
        yield* Pragma.reindex(posts);
        yield* Pragma.optimize;
        yield* Pragma.vacuum();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pragma-" });
        const copy = path.join(dir, "copy.db");
        yield* Pragma.vacuum({ into: copy });
        expect(yield* fs.exists(copy)).toBe(true);
      }),
    ),
  );
});
