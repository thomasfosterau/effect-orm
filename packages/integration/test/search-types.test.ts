/**
 * Type-level tests for the Postgres search operators, checked by `vp check`
 * (the runtime body is empty).
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { type Client, Database, Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import { Column, Pgvector, Search } from "@thomasfosterau/effect-orm-pg";

const docs = Table.make("docs", {
  id: Column.integer().autoIncrement(),
  title: Column.text(),
  config: Column.regconfig(),
  search: Column.tsvector(),
  draft: Column.tsvector().nullable(),
  embedding: Column.vector({ dimensions: 3 }),
  maybe: Column.vector({ dimensions: 3 }).nullable(),
});
const notes = Table.make("notes", { id: Column.integer().autoIncrement(), body: Column.text() });
const app = Database.make("app", Pgvector.extension, docs, notes);
declare const db: Client.Client<typeof app>;

type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("search types", () => {
  it("compiles", () => {});
});

export const searchTypeTests = () => {
  check("types full-text search", () => {
    const expr = Search.websearchToTsquery(docs.config, "cats");
    expectTypeOf(expr).toEqualTypeOf<Expr<Search.TsQuery, "docs" | PostgresOnly>>();
    expectTypeOf(Search.plaintoTsquery("cats")).toEqualTypeOf<Expr<Search.TsQuery, PostgresOnly>>();
    expectTypeOf(Search.matches(docs.search, expr)).toEqualTypeOf<
      Expr<boolean, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.matches(docs.draft, expr)).toEqualTypeOf<
      Expr<Option.Option<boolean>, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.tsRank(docs.search, expr)).toEqualTypeOf<
      Expr<number, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.tsRankCd(docs.draft, expr)).toEqualTypeOf<
      Expr<Option.Option<number>, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.toTsvector("english", notes.body)).toEqualTypeOf<
      Expr<string, "notes" | PostgresOnly>
    >();
    expectTypeOf(Search.tsHeadline("english", docs.title, expr)).toEqualTypeOf<
      Expr<string, "docs" | PostgresOnly>
    >();
    // @ts-expect-error a query must be built with a *Tsquery function, not a string
    Search.matches(docs.search, "cats");
    // @ts-expect-error a query must be built with a *Tsquery function, not text
    Search.matches(docs.search, docs.title);
    // @ts-expect-error a vector column is not a document
    Search.matches(docs.embedding, expr);
  });

  check("tracks the tables a search reads", () => {
    db.select({ id: notes.id })
      .from(notes)
      // @ts-expect-error the query reads docs, which the select does not have
      .where(Search.matches(Search.toTsvector(notes.body), Search.plaintoTsquery(docs.title)));
  });

  check("types trigram similarity", () => {
    expectTypeOf(Search.similarity(docs.title, "cat")).toEqualTypeOf<
      Expr<number, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.similar("cat", notes.body)).toEqualTypeOf<
      Expr<boolean, "notes" | PostgresOnly>
    >();
    // @ts-expect-error similarity compares text
    Search.similarity(docs.id, "cat");
  });

  check("types vector distances", () => {
    expectTypeOf(Search.cosineDistance(docs.embedding, [1, 2, 3])).toEqualTypeOf<
      Expr<number, "docs" | PostgresOnly>
    >();
    expectTypeOf(Search.l2Distance(docs.embedding, docs.maybe)).toEqualTypeOf<
      Expr<Option.Option<number>, "docs" | PostgresOnly>
    >();
    const nearest = db
      .select({ id: docs.id, d: Search.negativeInnerProduct(docs.embedding, [0, 0, 1]) })
      .from(docs);
    expectTypeOf<Success<typeof nearest>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly d: number }>
    >();
    // @ts-expect-error distances take vectors
    Search.l2Distance(docs.title, [1, 2, 3]);
    // @ts-expect-error distances take numbers
    Search.l2Distance(docs.embedding, ["1"]);
  });
};
