/**
 * Type-level tests for window functions, checked by `vp check` (the runtime
 * body is empty): result types, where a window function may be used, the
 * window's own tables, and which aggregates take `.over`.
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  type Client,
  Column,
  count,
  countDistinct,
  Database,
  desc,
  eq,
  firstValue,
  gt,
  lag,
  lastValue,
  lead,
  nthValue,
  rank,
  rowNumber,
  sum,
  Table,
} from "@thomasfosterau/effect-orm";
import type { Expr, WindowMarker } from "@thomasfosterau/effect-orm/Expr";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";

const authors = Table.make("authors", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id"),
  views: Column.integer(),
  score: Column.integer().nullable(),
});
const app = Database.make("app", authors, posts);
declare const db: Client.Client<typeof app>;

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;
type Col<E> = E extends Expr<infer T, infer L> ? { type: T; tables: L } : never;
type Rows<Q> = Q extends { asEffect(): Effect.Effect<infer A, any, any> } ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("window function types", () => {
  it("compiles", () => {});
});

export const windowTypeTests = () => {
  const byAuthor = { partitionBy: [posts.authorId], orderBy: [desc(posts.views)] };

  check("results are typed, and carry the window's tables", () => {
    const overResult = rowNumber().over(byAuthor);
    expectTypeOf<Col<typeof overResult>>().toEqualTypeOf<{
      type: number;
      tables: "posts" | WindowMarker;
    }>();
    const total = count().over();
    expectTypeOf<Col<typeof total>>().toEqualTypeOf<{ type: number; tables: WindowMarker }>();
    const running = sum(posts.views).over({
      orderBy: [posts.id],
      frame: { rows: ["unboundedPreceding"] },
    });
    expectTypeOf<Col<typeof running>>().toEqualTypeOf<{
      type: Option.Option<number>;
      tables: "posts" | WindowMarker;
    }>();
  });

  check("lag/lead are nullable unless given a default; nthValue is nullable", () => {
    const prev = lag(posts.views).over(byAuthor);
    expectTypeOf<Col<typeof prev>["type"]>().toEqualTypeOf<Option.Option<number>>();
    const next = lead(posts.views, 1, 0).over(byAuthor);
    expectTypeOf<Col<typeof next>["type"]>().toEqualTypeOf<number>();
    const viaExpr = lead(posts.views, 2, posts.id).over(byAuthor);
    expectTypeOf<Col<typeof viaExpr>["type"]>().toEqualTypeOf<number>();
    const second = nthValue(posts.views, 2).over(byAuthor);
    expectTypeOf<Col<typeof second>["type"]>().toEqualTypeOf<Option.Option<number>>();
    // @ts-expect-error the default must have the expression's type
    lag(posts.views, 1, "none");
  });

  check("in the selection and ORDER BY: rows are typed and the query runs", () => {
    const selectQuery = db
      .select({
        id: posts.id,
        n: rowNumber().over(byAuthor),
        prev: lag(posts.views).over(byAuthor),
      })
      .from(posts)
      .orderBy(rank().over({ orderBy: [posts.views] }));
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly id: number;
        readonly n: number;
        readonly prev: Option.Option<number>;
      }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
  });

  check("not in WHERE, GROUP BY, HAVING or a join condition", () => {
    db.select()
      .from(posts)
      // @ts-expect-error a window function can't be filtered on in WHERE
      .where(gt(rowNumber().over(byAuthor), 1));
    // @ts-expect-error nor grouped by
    db.select({ n: count() }).from(posts).groupBy(rowNumber().over());
    // @ts-expect-error nor in HAVING
    db.select({ n: count() }).from(posts).groupBy(posts.authorId).having(gt(rank().over(), 1));
    db.select()
      .from(posts)
      // @ts-expect-error nor in a join condition
      .innerJoin(authors, eq(authors.id, rowNumber().over()));
  });

  check("the window's tables must be in the query", () => {
    const selectQuery = db
      .select({ n: rowNumber().over({ partitionBy: [authors.name] }) })
      .from(posts);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<TableNotInQuery<"authors">>();
  });

  check("a window can't contain a window function", () => {
    // @ts-expect-error nested in ORDER BY
    rowNumber().over({ orderBy: [rowNumber().over()] });
    // @ts-expect-error nested in PARTITION BY
    sum(posts.views).over({ partitionBy: [rank().over()] });
  });

  check("outer joins: ranking and aggregates stay non-null, values become nullable", () => {
    const selectQuery = db
      .select({
        n: count(posts.id).over({ partitionBy: [authors.id] }),
        r: rank().over({ orderBy: [posts.views] }),
        first: firstValue(posts.views).over({ orderBy: [posts.id] }),
      })
      .from(authors)
      .leftJoin(posts, eq(posts.authorId, authors.id));
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly n: number;
        readonly r: number;
        readonly first: Option.Option<number>;
      }>
    >();
  });

  check("firstValue and lastValue are nullable with an explicit frame", () => {
    const plain = firstValue(posts.views).over({ orderBy: [posts.id] });
    expectTypeOf<Col<typeof plain>["type"]>().toEqualTypeOf<number>();
    const framed = lastValue(posts.views).over({
      orderBy: [posts.id],
      frame: { rows: [{ preceding: 2 }, { preceding: 1 }] },
    });
    expectTypeOf<Col<typeof framed>["type"]>().toEqualTypeOf<Option.Option<number>>();
  });

  check("DISTINCT aggregates take no window", () => {
    // @ts-expect-error neither dialect has count(DISTINCT ...) OVER
    void countDistinct(posts.id).over;
  });
};
