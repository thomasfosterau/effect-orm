import * as Array from "effect/Array";
import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Fts5, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const articles = Table.make("articles", {
  id: Column.integer().autoIncrement(),
  title: Column.text(),
  body: Column.text(),
  views: Column.integer().default(0),
});

const articlesSearch = Fts5.table(
  "articles_search",
  { title: Column.text(), body: Column.text() },
  { content: articles, tokenize: "porter unicode61" },
);

const notes = Fts5.table(
  "notes",
  { text: Column.text(), tag: Column.text() },
  { unindexed: ["tag"], prefix: [2, 3] },
);

const app = Database.make("app", Fts5.extension, articles, articlesSearch, notes);

const notesOf = (columns: Record<string, ReturnType<typeof Column.text>>) =>
  Database.make("app", Fts5.extension, Fts5.table("notes", columns));
const contentlessWords = (tokenize: string) =>
  Database.make(
    "other",
    Fts5.extension,
    Fts5.table("words", { text: Column.text() }, { content: "", tokenize }),
  );

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

describe("FTS5", () => {
  it.effect("renders the virtual table and its sync triggers", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(app);
        expect(plan.statements).toContain(
          `CREATE VIRTUAL TABLE "articles_search" USING fts5("title", "body", content='articles', content_rowid='id', tokenize='porter unicode61')`,
        );
        expect(plan.statements).toContain(
          `CREATE VIRTUAL TABLE "notes" USING fts5("text", "tag" UNINDEXED, prefix='2 3')`,
        );
      }),
    ),
  );

  it.effect("indexes an external content table and searches it", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(articles).values([
          { title: "Running with Effect", body: "Effects run in fibers" },
          { title: "SQLite search", body: "FTS5 indexes text for searching" },
        ]);
        yield* db
          .update(articles)
          .set({ body: "Effects are run by the runtime" })
          .where(eq(articles.id, 1));
        const rows = yield* db
          .select({
            id: articlesSearch.rowid,
            title: Fts5.highlight(articlesSearch, articlesSearch.title, "[", "]"),
            snippet: Fts5.snippet(articlesSearch, {
              column: articlesSearch.body,
              open: "<",
              close: ">",
              tokens: 4,
            }),
            score: Fts5.bm25(articlesSearch, 10, 1),
          })
          .from(articlesSearch)
          .where(Fts5.match(articlesSearch, Fts5.terms("run")))
          .orderBy(Fts5.rank(articlesSearch));
        expect(rows).toHaveLength(1);
        expect(plain(rows[0])).toMatchObject({ id: 1, title: "[Running] with Effect" });
        expect(yield* Effect.fromOption(Array.getUnsafe(rows, 0).snippet)).toContain("<run>");
        expect(Array.getUnsafe(rows, 0).score).toBeTypeOf("number");

        // Joined back to its table, and with a column filter.
        const joined = yield* db
          .select({ id: articles.id, views: articles.views })
          .from(articlesSearch)
          .innerJoin(articles, eq(articles.id, articlesSearch.rowid))
          .where(Fts5.match(articlesSearch.body, "index*"));
        expect(joined).toEqual([{ id: 2, views: 0 }]);

        yield* db.deleteFrom(articles).where(eq(articles.id, 2));
        const after = yield* db
          .select({ id: articlesSearch.rowid })
          .from(articlesSearch)
          .where(Fts5.match(articlesSearch, "fts5"));
        expect(after).toEqual([]);
      }),
    ),
  );

  it.effect("works through an alias, and with user input", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(notes).values([
          { text: 'say "hello" world', tag: "a" },
          { text: "hello AND goodbye", tag: "b" },
        ]);
        const aliasResult = Table.alias(notes, "n");
        const rows = yield* db
          .select({
            id: aliasResult.rowid,
            tag: aliasResult.tag,
            h: Fts5.highlight(aliasResult, aliasResult.text, "*", "*"),
          })
          .from(aliasResult)
          .where(Fts5.match(aliasResult, Fts5.terms('"hello" AND', { prefix: true })))
          .orderBy(Fts5.rank(aliasResult));
        expect(rows.map((row) => row.tag)).toEqual(["b"]);
        const none = yield* db
          .select()
          .from(notes)
          .where(Fts5.match(notes, Fts5.terms("  ")));
        expect(none).toEqual([]);
        const prefixed = yield* db
          .select({ tag: notes.tag })
          .from(notes)
          .where(Fts5.match(notes, Fts5.terms("good", { prefix: true })));
        expect(prefixed).toEqual([{ tag: "b" }]);
      }),
    ),
  );

  it.effect("keeps rows when the table changes", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(notes).values({ rowid: 7, text: "kept text", tag: "x" });
        yield* db.insert(articles).values({ title: "Indexed", body: "again" });
        const notes2 = Fts5.table(
          "notes",
          { text: Column.text(), tag: Column.text() },
          { tokenize: "trigram" },
        );
        const articlesSearch2 = Fts5.table(
          "articles_search",
          { title: Column.text() },
          { content: articles },
        );
        const app2 = Database.make("app", Fts5.extension, articles, articlesSearch2, notes2);
        yield* Migrator.apply(app2);
        const db2 = yield* Client.make(app2);
        expect(yield* db2.select().from(notes2).where(Fts5.match(notes2, "ept"))).toEqual([
          { rowid: 7, text: "kept text", tag: "x" },
        ]);
        expect(
          yield* db2
            .select({ id: articlesSearch2.rowid })
            .from(articlesSearch2)
            .where(Fts5.match(articlesSearch2, "indexed")),
        ).toEqual([{ id: 1 }]);
        void db;
      }),
    ),
  );

  it.effect("refuses changes that lose an index's own rows", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(notesOf({ text: Column.text(), tag: Column.text() }));
        yield* Migrator.apply(contentlessWords("unicode61"));

        const dropped = yield* Migrator.plan(notesOf({ text: Column.text() }));
        expect(dropped.losses).toEqual(["drop column notes.tag"]);
        // A contentless index can't be read back, so it starts again empty.
        const emptied = yield* Effect.flip(Migrator.apply(contentlessWords("trigram")));
        expect(emptied.message).toContain("recreate virtual_table words without its data");
      }),
    ),
  );

  it.effect("drops an index of another table without asking: it holds nothing of its own", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const plan = yield* Migrator.apply(Database.make("app", Fts5.extension, articles, notes));
        expect(plan.destructive).toBe(false);
      }),
    ),
  );
});
