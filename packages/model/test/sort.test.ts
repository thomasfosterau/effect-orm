import { describe, expect, it } from "@effect/vitest";
import { asc, Column, desc, Expr, Table, View } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Sort } from "../src/index.ts";

const articles = Table.make("articles", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  rating: Column.numeric().nullable(),
  modified: Column.timestamp(),
  secret: Column.text(),
  tags: Pg.Column.text().array(),
  search: Pg.Column.tsvector(),
  settings: Pg.Column.jsonb(Schema.String),
});

const sort = Sort.make(articles, {
  hidden: ["modified", "secret"],
  fields: { updatedAt: articles.modified },
  fallback: [desc(articles.modified)],
});

const shown = Array.map((term: Sort.OrderTerm) => {
  const { expr, direction } = Expr.isExpr(term) ? asc(term) : term;
  return [expr.node._tag === "Column" ? expr.node.name : expr.node._tag, direction];
});

describe("Sort", () => {
  it("offers the columns with a useful order", () => {
    expect(Record.keys(sort.fields)).toEqual(["id", "title", "rating", "updatedAt"]);
  });

  it.effect.each([
    {
      asked: [],
      order: [
        ["modified", "DESC"],
        ["id", "DESC"],
      ],
    },
    {
      asked: [{ field: "title", direction: "asc" }],
      order: [
        ["title", "ASC"],
        ["id", "ASC"],
      ],
    },
    {
      asked: [
        { field: "updatedAt", direction: "desc" },
        { field: "title", direction: "asc" },
        { field: "updatedAt", direction: "asc" },
      ],
      order: [
        ["modified", "DESC"],
        ["title", "ASC"],
        ["id", "ASC"],
      ],
    },
    { asked: [{ field: "id", direction: "desc" }], order: [["id", "DESC"]] },
  ] satisfies ReadonlyArray<{
    readonly asked: ReadonlyArray<Sort.SortKey>;
    readonly order: ReadonlyArray<ReadonlyArray<string>>;
  }>)("closes $asked with the primary key", ({ asked, order }) =>
    Effect.gen(function* () {
      expect(shown(yield* sort.order(asked))).toEqual(order);
    }),
  );

  it.effect.each(["secret", "toString"])("refuses %s, and says what it allows", (field) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(sort.order([{ field, direction: "asc" }]));
      expect(error).toMatchObject({ field, allowed: ["id", "rating", "title", "updatedAt"] });
    }),
  );

  it("needs a tiebreak for a view", () => {
    const view = View.make("titles", (query) =>
      query.select({ title: articles.title }).from(articles),
    );
    expect(() => Sort.make(view)).toThrow(/"titles" needs a tiebreak/);
  });
});
