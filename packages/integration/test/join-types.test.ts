/**
 * Type-level tests for outer joins, checked by `vp check` (the runtime body
 * is empty): which tables' columns become nullable after a LEFT, RIGHT or
 * FULL JOIN, in a selection and in whole rows.
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import type { QueryError } from "@thomasfosterau/effect-orm/Connection";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import {
  type Client,
  Column,
  count,
  countOf,
  Database,
  eq,
  max,
  natural,
  Table,
  using,
} from "@thomasfosterau/effect-orm";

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
type Run<Q> = Q extends { asEffect(): Effect.Effect<any, any, infer R> } ? R : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("outer join types", () => {
  it("compiles", () => {});
});

export const joinTypeTests = () => {
  check("rightJoin: the tables joined before it become nullable", () => {
    const selectQuery = db
      .select({ name: users.name, title: posts.title, tag: tags.tag })
      .from(users)
      .innerJoin(posts, eq(posts.authorId, users.id))
      .rightJoin(tags, eq(tags.postId, posts.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly name: Option.Option<string>;
      readonly title: Option.Option<string>;
      readonly tag: string;
    }>();
  });

  check("fullJoin: both sides become nullable", () => {
    const selectQuery = db
      .select({ name: users.name, title: posts.title })
      .from(users)
      .fullJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly name: Option.Option<string>;
      readonly title: Option.Option<string>;
    }>();
  });

  check("a table joined after a rightJoin keeps its own nullability", () => {
    const selectQuery = db
      .select({ name: users.name, title: posts.title, tag: tags.tag })
      .from(users)
      .rightJoin(posts, eq(posts.authorId, users.id))
      .innerJoin(tags, eq(tags.postId, posts.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly name: Option.Option<string>;
      readonly title: string;
      readonly tag: string;
    }>();
  });

  check("whole rows nest by table, null when unmatched", () => {
    const selectQuery = db.select().from(users).rightJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly users: Option.Option<{ readonly id: number; readonly name: string }>;
      readonly posts: { readonly id: number; readonly authorId: number; readonly title: string };
    }>();
  });

  check("nested selections: objects of fields, nullable field by field", () => {
    const selectQuery = db
      .select({
        id: users.id,
        author: { name: users.name, latest: { title: posts.title, id: posts.id } },
        post: posts,
      })
      .from(users)
      .leftJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly id: number;
      readonly author: {
        readonly name: string;
        readonly latest: {
          readonly title: Option.Option<string>;
          readonly id: Option.Option<number>;
        };
      };
      readonly post: Option.Option<{
        readonly id: number;
        readonly authorId: number;
        readonly title: string;
      }>;
    }>();
    // A nested field's table must be in the query too.
    const missing = db.select({ a: { tag: tags.tag } }).from(users);
    expectTypeOf<Run<typeof missing>>().toEqualTypeOf<TableNotInQuery<"tags">>();
  });

  check("countOf correlates with the tables of the query around it", () => {
    const expr = countOf(posts, eq(posts.authorId, users.id));
    expectTypeOf(expr).toEqualTypeOf<Expr<number, "users">>();
    const selectQuery = db.select({ name: users.name, n: expr }).from(users);
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly name: string;
      readonly n: number;
    }>();
    const alone = db.select({ n: expr }).from(tags);
    expectTypeOf<Run<typeof alone>>().toEqualTypeOf<TableNotInQuery<"users">>();
    expectTypeOf(db.count(posts)).toEqualTypeOf<Effect.Effect<number, QueryError>>();
  });

  check("aggregates: count stays non-null, max is nullable anyway", () => {
    const selectQuery = db
      .select({ n: count(users.id), last: max(posts.id) })
      .from(users)
      .fullJoin(posts, eq(posts.authorId, users.id));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly n: number;
      readonly last: Option.Option<number>;
    }>();
  });

  check("the join condition reads only tables in the query", () => {
    db.select()
      .from(users)
      // @ts-expect-error tags is not in this query
      .rightJoin(posts, eq(tags.postId, posts.id));
  });

  check("using(...) takes keys both sides have; natural() takes nothing", () => {
    const selectQuery = db
      .select({ name: users.name, title: posts.title })
      .from(users)
      .leftJoin(posts, using("id"));
    expectTypeOf<Row<typeof selectQuery>>().toEqualTypeOf<{
      readonly name: string;
      readonly title: Option.Option<string>;
    }>();
    db.select().from(users).innerJoin(posts, using("id")).fullJoin(tags, natural());
    // @ts-expect-error tags has no authorId
    db.select().from(posts).innerJoin(tags, using("authorId"));
    // The tables before it are checked when the SQL is compiled, not here
    // (checking them in the type costs every query; see joins.ts).
    db.select().from(users).innerJoin(tags, using("postId"));
    // @ts-expect-error using needs a key
    db.select().from(users).innerJoin(posts, using());
  });
};
