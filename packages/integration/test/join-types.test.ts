/**
 * Type-level tests for outer joins, checked by `vp check` (the runtime body
 * is empty): which tables' columns become nullable after a LEFT, RIGHT or
 * FULL JOIN, in a selection and in whole rows.
 */
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { type Client, Column, count, Database, eq, max, Table } from "@thomasfosterau/effect-orm";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id"),
  title: Column.text(),
});
const tags = Table.make("tags", {
  postId: Column.integer().named("post_id"),
  tag: Column.text(),
});
const app = Database.make("app", users, posts, tags);
declare const db: Client.Client<typeof app>;

type Rows<Q> = Q extends { asEffect(): Effect.Effect<infer A, any, any> } ? A : never;
type Row<Q> = Rows<Q> extends ReadonlyArray<infer R> ? R : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("outer join types", () => {
  it("compiles", () => {});
});

export const joinTypeTests = () => {
  check("rightJoin: the tables joined before it become nullable", () => {
    const q = db
      .select({ name: users.name, title: posts.title, tag: tags.tag })
      .from(users)
      .innerJoin(posts, eq(posts.authorId, users.id))
      .rightJoin(tags, eq(tags.postId, posts.id));
    expectTypeOf<Row<typeof q>>().toEqualTypeOf<{
      readonly name: string | null;
      readonly title: string | null;
      readonly tag: string;
    }>();
  });

  check("fullJoin: both sides become nullable", () => {
    const q = db
      .select({ name: users.name, title: posts.title })
      .from(users)
      .fullJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof q>>().toEqualTypeOf<{
      readonly name: string | null;
      readonly title: string | null;
    }>();
  });

  check("a table joined after a rightJoin keeps its own nullability", () => {
    const q = db
      .select({ name: users.name, title: posts.title, tag: tags.tag })
      .from(users)
      .rightJoin(posts, eq(posts.authorId, users.id))
      .innerJoin(tags, eq(tags.postId, posts.id));
    expectTypeOf<Row<typeof q>>().toEqualTypeOf<{
      readonly name: string | null;
      readonly title: string;
      readonly tag: string;
    }>();
  });

  check("whole rows nest by table, null when unmatched", () => {
    const q = db.select().from(users).rightJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof q>>().toEqualTypeOf<{
      readonly users: { readonly id: number; readonly name: string } | null;
      readonly posts: { readonly id: number; readonly authorId: number; readonly title: string };
    }>();
  });

  check("aggregates: count stays non-null, max is nullable anyway", () => {
    const q = db
      .select({ n: count(users.id), last: max(posts.id) })
      .from(users)
      .fullJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof q>>().toEqualTypeOf<{
      readonly n: number;
      readonly last: number | null;
    }>();
  });

  check("the join condition reads only tables in the query", () => {
    db.select()
      .from(users)
      // @ts-expect-error tags is not in this query
      .rightJoin(posts, eq(tags.postId, posts.id));
  });
};
