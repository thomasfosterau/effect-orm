/**
 * Type-level tests for aggregates, checked by `vp check` (the runtime body
 * is empty): `.filter(...)`, `stringAgg`, and Postgres's array and boolean
 * aggregates.
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  asc,
  type Client,
  count,
  countDistinct,
  Database,
  eq,
  gt,
  rowNumber,
  stringAgg,
  sum,
} from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const authors = Pg.Table.make("authors", {
  id: Pg.Column.integer().autoIncrement(),
  name: Pg.Column.text(),
});
const posts = Pg.Table.make("posts", {
  id: Pg.Column.integer().autoIncrement(),
  authorId: Pg.Column.integer().named("author_id"),
  title: Pg.Column.text(),
  views: Pg.Column.integer(),
});
const notes = Sqlite.Table.make("notes", {
  id: Sqlite.Column.integer().autoIncrement(),
  body: Sqlite.Column.text(),
});
const app = Database.make("app", authors, posts);
const lite = Database.make("lite", notes);
declare const db: Client.Client<typeof app>;
declare const ldb: Client.Client<typeof lite>;

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;
type Col<E> = E extends Expr<infer T, infer L> ? { type: T; tables: L } : never;
type Rows<Q> = Q extends { asEffect(): Effect.Effect<infer A, any, any> } ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("aggregate types", () => {
  it("compiles", () => {});
});

export const aggregateTypeTests = () => {
  check("filter keeps the type and adds the predicate's tables", () => {
    const node = count().filter(gt(posts.views, 10));
    expectTypeOf<Col<typeof node>>().toEqualTypeOf<{ type: number; tables: "posts" }>();
    const total = sum(posts.views).filter(eq(authors.name, "Ada")).filter(gt(posts.id, 1));
    expectTypeOf<Col<typeof total>>().toEqualTypeOf<{
      type: Option.Option<number>;
      tables: "posts" | "authors";
    }>();
    // A filtered aggregate can still be windowed; a DISTINCT one can't.
    void count().filter(gt(posts.views, 10)).over;
    // @ts-expect-error count(DISTINCT ...) has no window
    void countDistinct(posts.id).filter(gt(posts.views, 10)).over;
  });

  check("a filter's tables must be in the query; no window functions in it", () => {
    const selectQuery = db.select({ n: count().filter(eq(authors.name, "Ada")) }).from(posts);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<TableNotInQuery<"authors">>();
    // @ts-expect-error a window function can't be used in an aggregate
    count().filter(gt(rowNumber().over(), 1));
  });

  check("a filtered count stays non-null over an outer join", () => {
    const selectQuery = db
      .select({ name: authors.name, n: count(posts.id).filter(gt(posts.views, 10)) })
      .from(authors)
      .leftJoin(posts, eq(posts.authorId, authors.id))
      .groupBy(authors.name);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly name: string; readonly n: number }>
    >();
  });

  check("stringAgg: strings only; ordered ones take no window", () => {
    const all = stringAgg(posts.title, ", ");
    expectTypeOf<Col<typeof all>>().toEqualTypeOf<{
      type: Option.Option<string>;
      tables: "posts";
    }>();
    void all.over;
    const ordered = stringAgg(posts.title, ", ", { orderBy: [asc(authors.name)] });
    expectTypeOf<Col<typeof ordered>>().toEqualTypeOf<{
      type: Option.Option<string>;
      tables: "posts" | "authors";
    }>();
    // @ts-expect-error an ordered aggregate can't be a window function
    void ordered.over;
    // @ts-expect-error a number is not a string
    stringAgg(posts.views, ", ");
    // Portable: SQLite has string_agg too.
    const selectQuery = ldb.select({ all: stringAgg(notes.body, "\n") }).from(notes);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
  });

  check("Postgres aggregates: typed, and Postgres only", () => {
    const views = Pg.Postgres.arrayAgg(posts.views, { orderBy: [posts.id] });
    expectTypeOf<Col<typeof views>["type"]>().toEqualTypeOf<Option.Option<ReadonlyArray<number>>>();
    const selectQuery = db
      .select({
        views: Pg.Postgres.arrayAgg(posts.views),
        all: Pg.Postgres.boolAnd(gt(posts.views, 5)),
        any: Pg.Postgres.boolOr(gt(posts.views, 5)).filter(gt(posts.id, 1)),
      })
      .from(posts);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly views: Option.Option<ReadonlyArray<number>>;
        readonly all: Option.Option<boolean>;
        readonly any: Option.Option<boolean>;
      }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    const onSqlite = ldb.select({ ids: Pg.Postgres.arrayAgg(notes.id) }).from(notes);
    expectTypeOf<Run<typeof onSqlite>>().toEqualTypeOf<TableNotInQuery<"(Postgres only)">>();
  });

  check("Postgres statistics and ordered-set aggregates", () => {
    const sd = Pg.Postgres.stddev(posts.views);
    expectTypeOf<Col<typeof sd>["type"]>().toEqualTypeOf<Option.Option<number>>();
    void sd.over;
    // @ts-expect-error statistics are over numbers
    Pg.Postgres.variance(posts.title);
    const median = Pg.Postgres.percentileCont(0.5, posts.views);
    expectTypeOf<Col<typeof median>["type"]>().toEqualTypeOf<Option.Option<number>>();
    // @ts-expect-error an ordered-set aggregate can't be a window function
    void median.over;
    const common = Pg.Postgres.mode(posts.title);
    expectTypeOf<Col<typeof common>["type"]>().toEqualTypeOf<Option.Option<string>>();
    const disc = Pg.Postgres.percentileDisc(0.9, posts.title).filter(gt(posts.views, 1));
    expectTypeOf<Col<typeof disc>["type"]>().toEqualTypeOf<Option.Option<string>>();
    const onSqlite = ldb.select({ m: Pg.Postgres.mode(notes.body) }).from(notes);
    expectTypeOf<Run<typeof onSqlite>>().toEqualTypeOf<TableNotInQuery<"(Postgres only)">>();
  });

  check("Postgres hypothetical-set aggregates", () => {
    const hypotheticalRankResult = Pg.Postgres.hypotheticalRank(40, posts.views);
    expectTypeOf<Col<typeof hypotheticalRankResult>>().toEqualTypeOf<{
      type: number;
      tables: "posts" | "(Postgres only)";
    }>();
    const byTitle = Pg.Postgres.hypotheticalCumeDist("M", posts.title).filter(gt(posts.views, 1));
    expectTypeOf<Col<typeof byTitle>["type"]>().toEqualTypeOf<number>();
    // @ts-expect-error the value has the sorted expression's type
    Pg.Postgres.hypotheticalRank("40", posts.views);
    // @ts-expect-error a hypothetical-set aggregate can't be a window function
    void hypotheticalRankResult.over;
    const onSqlite = ldb.select({ r: Pg.Postgres.hypotheticalDenseRank(1, notes.id) }).from(notes);
    expectTypeOf<Run<typeof onSqlite>>().toEqualTypeOf<TableNotInQuery<"(Postgres only)">>();
  });

  check("grouping sets make the grouped tables nullable (Postgres)", () => {
    const { rollup, cube, groupingSets, grouping } = Pg.Postgres;
    const selectQuery = db
      .select({ author: authors.name, title: posts.title, n: count(), g: grouping(authors.name) })
      .from(authors)
      .innerJoin(posts, eq(posts.authorId, authors.id))
      .groupBy(rollup(authors.name), posts.title);
    type R = Rows<typeof selectQuery>[number];
    expectTypeOf<R>().toEqualTypeOf<{
      readonly author: Option.Option<string>;
      readonly title: string;
      readonly n: number;
      readonly g: number;
    }>();
    // A plain GROUP BY changes nothing.
    const plain = db.select({ author: authors.name }).from(authors).groupBy(authors.name);
    expectTypeOf<Rows<typeof plain>[number]>().toEqualTypeOf<{ readonly author: string }>();
    db.select({ n: count() }).from(posts).groupBy(cube(posts.title, posts.views));
    db.select({ n: count() })
      .from(posts)
      .groupBy(groupingSets([posts.title], []));
    // @ts-expect-error ROLLUP is Postgres only
    ldb.select({ n: count() }).from(notes).groupBy(rollup(notes.body));
    // @ts-expect-error authors is not in this query
    db.select({ n: count() }).from(posts).groupBy(rollup(authors.name));
  });
};
