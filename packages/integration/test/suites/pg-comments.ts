/**
 * `COMMENT ON`: comments on tables, columns, views, sequences and functions,
 * set on create and changed in place.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { comment, Database, sql, Table, View } from "@thomasfosterau/effect-orm";
import { Column, Function, Sequence } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";
import * as R from "effect/Record";

export const postgresComments = (h: Harness) => {
  const schema = (v: 1 | 2) => {
    const books = comment(
      Table.make("books", {
        id: Column.integer().primaryKey(),
        title: v === 1 ? Column.text().comment("As printed on the cover") : Column.text(),
      }),
      v === 1 ? "One row per edition" : "One row per edition, reprints included",
    );
    const titles = comment(
      View.make("book_titles", (q) => q.select({ title: books.title }).from(books)),
      v === 1 ? "Titles only" : undefined,
    );
    const isbn = comment(Sequence.make("isbn_seq"), "Our own numbering");
    const double = comment(
      Function.make(
        "double_it",
        { args: { n: Column.integer() }, returns: Column.integer(), volatility: "immutable" },
        ({ n }) => Function.sql(sql`${n} * 2`.as(Schema.Number)),
      ),
      "Twice n",
    );
    return Database.make("pgcomments", { books, titles, isbn, double });
  };

  describe("postgres comments", () => {
    test(h, "COMMENT ON objects and columns, changed in place", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.plan(schema(1));
        expect(plan.statements).toContain(`COMMENT ON TABLE "books" IS 'One row per edition'`);
        expect(plan.statements).toContain(
          `COMMENT ON COLUMN "books"."title" IS 'As printed on the cover'`,
        );
        expect(plan.statements).toContain(
          `COMMENT ON FUNCTION "double_it"("n" integer) IS 'Twice n'`,
        );
        yield* setup(h, schema(1));
        const comments = () =>
          rawQuery<{ name: string; comment: Option.Option<string> }>(
            `SELECT 'books' AS name, obj_description(to_regclass('books'), 'pg_class') AS comment
             UNION ALL SELECT 'title', col_description(to_regclass('books'), 2)
             UNION ALL SELECT 'titles', obj_description(to_regclass('book_titles'), 'pg_class')
             UNION ALL SELECT 'isbn', obj_description(to_regclass('isbn_seq'), 'pg_class')
             UNION ALL SELECT 'double', obj_description(to_regprocedure('double_it(integer)'), 'pg_proc')`,
          ).pipe(Effect.map((rows) => R.fromEntries(rows.map((r) => [r.name, r.comment]))));
        expect(yield* comments()).toEqual({
          books: "One row per edition",
          title: "As printed on the cover",
          titles: "Titles only",
          isbn: "Our own numbering",
          double: "Twice n",
        });
        const plan2 = yield* h.migrator.apply(schema(2));
        expect(plan2.statements).toEqual([
          `COMMENT ON COLUMN "books"."title" IS NULL`,
          `COMMENT ON TABLE "books" IS 'One row per edition, reprints included'`,
          `COMMENT ON VIEW "book_titles" IS NULL`,
        ]);
        expect(yield* comments()).toEqual({
          books: "One row per edition, reprints included",
          title: null,
          titles: null,
          isbn: "Our own numbering",
          double: "Twice n",
        });
        expect((yield* h.migrator.apply(schema(2))).changes).toEqual([]);
      }),
    );
  });
};
