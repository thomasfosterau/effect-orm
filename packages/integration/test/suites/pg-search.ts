/**
 * Postgres search operators: full-text on every Postgres, trigram and vector
 * distance where the extensions exist (the real servers, not PGlite).
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { Database, desc, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Extensions, Pgvector, Search } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test, plain } from "../harness.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

const byTitle = (rows: ReadonlyArray<{ readonly title: string }>) => rows.map((row) => row.title);

export const postgresSearch = (h: Harness) => {
  const docs = Table.make("docs", {
    id: Column.integer().autoIncrement(),
    title: Column.text(),
    config: Column.regconfig().default("simple"),
    search: Column.tsvector().nullable(),
  });
  const app = Database.make("search", { docs });

  const seed = (db: Effect.Success<ReturnType<typeof setup<typeof app>>>) =>
    Effect.gen(function* () {
      yield* db.insert(docs).values([
        { title: "The fat cat sat on the mat", config: "english" },
        { title: "Cats and rats", config: "english" },
        { title: "Un chat gris", config: "simple" },
      ]);
      yield* db
        .update(docs)
        .set({ search: Search.toTsvector(docs.config, docs.title) })
        .all();
    });

  describe("postgres search", () => {
    test(h, "matches and ranks with each row's configuration", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* seed(db);
        const expr = Search.websearchToTsquery(docs.config, "cats");
        const rank = Search.tsRank(docs.search, expr);
        const rows = yield* db
          .select({ title: docs.title, rank })
          .from(docs)
          .where(Search.matches(docs.search, expr))
          .orderBy(desc(rank), docs.id);
        expect(
          Array.sort(
            rows.map((row) => row.title),
            Order.String,
          ),
        ).toEqual(["Cats and rats", "The fat cat sat on the mat"]);
        expect(
          rows.every((row) => Predicate.isNumber(plain(row.rank)) && plain(row.rank) > 0),
        ).toBe(true);
        const config = yield* db
          .select({ config: docs.config })
          .from(docs)
          .where(eq(docs.id, 3))
          .one();
        expect(config.config).toBe("simple");
      }),
    );

    test(h, "query builders, a named configuration, weights and cover density", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* seed(db);
        const titles = (query: ReturnType<typeof Search.toTsquery<"english", string>>) =>
          db
            .select({ title: docs.title })
            .from(docs)
            .where(Search.matches(Search.toTsvector("english", docs.title), query))
            .orderBy(docs.id);
        expect(byTitle(yield* titles(Search.toTsquery("english", "fat & cat")))).toEqual([
          "The fat cat sat on the mat",
        ]);
        expect(byTitle(yield* titles(Search.plaintoTsquery("english", "rats cats")))).toEqual([
          "Cats and rats",
        ]);
        expect(byTitle(yield* titles(Search.phrasetoTsquery("english", "cat sat")))).toEqual([
          "The fat cat sat on the mat",
        ]);
        expect(byTitle(yield* titles(Search.websearchToTsquery("english", "cat -fat")))).toEqual([
          "Cats and rats",
        ]);
        const weighted = Search.setweight(Search.toTsvector("english", docs.title), "A");
        const expr = Search.websearchToTsquery("english", "cat");
        const ranks = yield* db
          .select({
            plain: Search.tsRank(weighted, expr),
            weighted: Search.tsRank(weighted, expr, { weights: [0, 0, 0, 0.5], normalization: 1 }),
            cd: Search.tsRankCd(weighted, expr),
          })
          .from(docs)
          .where(eq(docs.id, 2))
          .one();
        expect(ranks.weighted).toBeLessThan(ranks.plain);
        expect(ranks.cd).toBeGreaterThan(0);
      }),
    );

    test(h, "headlines mark the matches", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* seed(db);
        const row = yield* db
          .select({
            headline: Search.tsHeadline(
              "english",
              docs.title,
              Search.websearchToTsquery("english", "rats"),
              "StartSel=[, StopSel=]",
            ),
          })
          .from(docs)
          .where(eq(docs.id, 2))
          .one();
        expect(row.headline).toBe("Cats and [rats]");
      }),
    );

    // pg_trgm and pgvector are not in PGlite; the CI servers have both.
    describe.runIf(h.name === "postgres")("on Postgres", () => {
      const trgm = Extensions.pgTrgm.with({ schema: "public" });
      const pgvector = Pgvector.extension.with({ schema: "public" });
      const items = Table.make("items", {
        id: Column.integer().autoIncrement(),
        name: Column.text(),
        embedding: Column.vector({ dimensions: 2, extension: pgvector }).nullable(),
      });
      const extended = Database.make("extended", { trgm, pgvector, items });

      test(h, "trigram similarity and its operators", () =>
        Effect.gen(function* () {
          const db = yield* setup(h, extended);
          yield* db
            .insert(items)
            .values([{ name: "postgres" }, { name: "postgis" }, { name: "sqlite" }]);
          const score = Search.similarity(items.name, "postgre");
          const rows = yield* db
            .select({ name: items.name, score })
            .from(items)
            .where(Search.similar(items.name, "postgre"))
            .orderBy(desc(score));
          expect(rows.map((row) => row.name)).toEqual(["postgres", "postgis"]);
          expect(Array.getUnsafe(rows, 0).score).toBeGreaterThan(Array.getUnsafe(rows, 1).score);
          const words = yield* db
            .select({ name: items.name, score: Search.wordSimilarity("lite", items.name) })
            .from(items)
            .where(Search.wordSimilar("lite", items.name));
          expect(words.map((word) => word.name)).toEqual(["sqlite"]);
        }),
      );

      test(h, "vector distances, against a value or another vector", () =>
        Effect.gen(function* () {
          const db = yield* setup(h, extended);
          yield* db.insert(items).values([
            { name: "east", embedding: [1, 0] },
            { name: "north", embedding: [0, 2] },
            { name: "none", embedding: Option.none() },
          ]);
          const near = yield* db
            .select({
              name: items.name,
              l2: Search.l2Distance(items.embedding, [1, 0]),
              cosine: Search.cosineDistance(items.embedding, [1, 1]),
              ip: Search.negativeInnerProduct(items.embedding, [1, 1]),
            })
            .from(items)
            .orderBy(Search.l2Distance(items.embedding, [1, 0]));
          expect(plain(near)).toEqual([
            { name: "east", l2: 0, cosine: expect.closeTo(1 - Math.SQRT1_2, 6), ip: -1 },
            {
              name: "north",
              l2: Math.sqrt(5),
              cosine: expect.closeTo(1 - Math.SQRT1_2, 6),
              ip: -2,
            },
            { name: "none", l2: null, cosine: null, ip: null },
          ]);
          const self = yield* db
            .select({ d: Search.cosineDistance(items.embedding, items.embedding) })
            .from(items)
            .where(eq(items.name, "north"))
            .one();
          expect(plain(self.d)).toBe(0);
        }),
      );
    });
  });
};
