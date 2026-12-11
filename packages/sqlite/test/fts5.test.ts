import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { Client, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Fts5, layer, Migrator } from "../src/index.ts";

const fts5 = Fts5.extension;

const articles = Table.make("articles", {
  id: Column.integer().autoIncrement(),
  title: Column.text(),
  body: Column.text(),
  views: Column.integer().default(0),
});

const articlesSearch = fts5.table(
  "articles_search",
  { title: Column.text(), body: Column.text() },
  { content: articles, tokenize: "porter unicode61" },
);

const notes = fts5.table(
  "notes",
  { text: Column.text(), tag: Column.text() },
  { unindexed: ["tag"], prefix: [2, 3] },
);

const app = Database.make("app", fts5, articles, articlesSearch, notes);

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer({ filename: ":memory:" }))));

describe("FTS5", () => {
  it("renders the virtual table and its sync triggers", () =>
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
    ));

  it("indexes an external content table and searches it", () =>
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
            title: fts5.highlight(articlesSearch, articlesSearch.title, "[", "]"),
            snippet: fts5.snippet(articlesSearch, {
              column: articlesSearch.body,
              open: "<",
              close: ">",
              tokens: 4,
            }),
            score: fts5.bm25(articlesSearch, 10, 1),
          })
          .from(articlesSearch)
          .where(fts5.match(articlesSearch, Fts5.terms("run")))
          .orderBy(fts5.rank(articlesSearch));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: 1, title: "[Running] with Effect" });
        expect(rows[0]!.snippet).toContain("<run>");
        expect(typeof rows[0]!.score).toBe("number");

        // Joined back to its table, and with a column filter.
        const joined = yield* db
          .select({ id: articles.id, views: articles.views })
          .from(articlesSearch)
          .innerJoin(articles, eq(articles.id, articlesSearch.rowid))
          .where(fts5.match(articlesSearch.body, "index*"));
        expect(joined).toEqual([{ id: 2, views: 0 }]);

        yield* db.deleteFrom(articles).where(eq(articles.id, 2));
        const after = yield* db
          .select({ id: articlesSearch.rowid })
          .from(articlesSearch)
          .where(fts5.match(articlesSearch, "fts5"));
        expect(after).toEqual([]);
      }),
    ));

  it("works through an alias, and with user input", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(notes).values([
          { text: 'say "hello" world', tag: "a" },
          { text: "hello AND goodbye", tag: "b" },
        ]);
        const n = Table.alias(notes, "n");
        const rows = yield* db
          .select({ id: n.rowid, tag: n.tag, h: fts5.highlight(n, n.text, "*", "*") })
          .from(n)
          .where(fts5.match(n, Fts5.terms('"hello" AND', { prefix: true })))
          .orderBy(fts5.rank(n));
        expect(rows.map((r) => r.tag)).toEqual(["b"]);
        const none = yield* db
          .select()
          .from(notes)
          .where(fts5.match(notes, Fts5.terms("  ")));
        expect(none).toEqual([]);
        const prefixed = yield* db
          .select({ tag: notes.tag })
          .from(notes)
          .where(fts5.match(notes, Fts5.terms("good", { prefix: true })));
        expect(prefixed).toEqual([{ tag: "b" }]);
      }),
    ));

  it("keeps rows when the table changes", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(notes).values({ rowid: 7, text: "kept text", tag: "x" });
        yield* db.insert(articles).values({ title: "Indexed", body: "again" });
        const notes2 = fts5.table(
          "notes",
          { text: Column.text(), tag: Column.text() },
          { tokenize: "trigram" },
        );
        const articlesSearch2 = fts5.table(
          "articles_search",
          { title: Column.text() },
          { content: articles },
        );
        const app2 = Database.make("app", fts5, articles, articlesSearch2, notes2);
        yield* Migrator.apply(app2);
        const db2 = yield* Client.make(app2);
        expect(yield* db2.select().from(notes2).where(fts5.match(notes2, "ept"))).toEqual([
          { rowid: 7, text: "kept text", tag: "x" },
        ]);
        expect(
          yield* db2
            .select({ id: articlesSearch2.rowid })
            .from(articlesSearch2)
            .where(fts5.match(articlesSearch2, "indexed")),
        ).toEqual([{ id: 1 }]);
        void db;
      }),
    ));
});
