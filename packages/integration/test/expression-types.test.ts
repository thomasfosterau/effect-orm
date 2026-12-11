/**
 * Type-level tests for CASE, COALESCE, NULLIF, CAST, IS DISTINCT FROM and
 * GREATEST / LEAST, checked by `vp check` (the runtime body is empty).
 */
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  asc,
  caseOf,
  caseWhen,
  cast,
  type Client,
  coalesce,
  Database,
  eq,
  greatest,
  gte,
  isDistinctFrom,
  least,
  nullif,
  Table,
} from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column } from "@thomasfosterau/effect-orm-pg";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  bio: Column.text().nullable(),
  age: Column.integer().nullable(),
  status: Column.literals(["a", "b"]),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer(),
  views: Column.integer(),
});
const app = Database.make("app", { users, posts });
declare const db: Client.Client<typeof app>;

type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("expression types", () => {
  it("compiles", () => {});
});

export const expressionTypeTests = () => {
  check("coalesce is non-null once any argument is", () => {
    expectTypeOf(coalesce(users.age, 0)).toEqualTypeOf<Expr<number, "users">>();
    expectTypeOf(coalesce(users.bio, users.name)).toEqualTypeOf<Expr<string, "users">>();
    expectTypeOf(coalesce(users.bio, users.bio)).toEqualTypeOf<Expr<string | null, "users">>();
    expectTypeOf(coalesce(users.age, posts.views)).toEqualTypeOf<Expr<number, "users" | "posts">>();
    // @ts-expect-error a fallback of another type
    coalesce(users.age, "none");
    // @ts-expect-error an expression of another type
    coalesce(users.age, users.name);
  });

  check("nullif, greatest, least, isDistinctFrom", () => {
    expectTypeOf(nullif(posts.views, 0)).toEqualTypeOf<Expr<number | null, "posts">>();
    expectTypeOf(greatest(users.age, 1)).toEqualTypeOf<Expr<number, "users">>();
    expectTypeOf(least(users.age, users.age)).toEqualTypeOf<Expr<number | null, "users">>();
    expectTypeOf(isDistinctFrom(users.bio, null)).toEqualTypeOf<Expr<boolean, "users">>();
    expectTypeOf(isDistinctFrom(users.age, posts.views)).toEqualTypeOf<
      Expr<boolean, "users" | "posts">
    >();
    // @ts-expect-error compared with another type
    isDistinctFrom(users.age, "x");
  });

  check("CASE results", () => {
    const heat = caseWhen(gte(posts.views, 100), "hot").when(gte(posts.views, 10), "warm");
    expectTypeOf(heat.else("cold")).toEqualTypeOf<Expr<string, "posts">>();
    expectTypeOf(heat).toExtend<Expr<string | null, "posts">>();
    expectTypeOf(caseWhen(gte(posts.views, 1), users.name).else(null)).toEqualTypeOf<
      Expr<string | null, "posts" | "users">
    >();
    expectTypeOf(caseOf(users.status).when("a", 1).else(2)).toEqualTypeOf<Expr<number, "users">>();
    // @ts-expect-error results of different types
    caseWhen(gte(posts.views, 1), "a").else(1);
    // @ts-expect-error not a value of the subject's type
    caseOf(users.status).when("c", 1);
  });

  check("cast takes a column type", () => {
    expectTypeOf(cast(posts.views, Column.text())).toEqualTypeOf<Expr<string, "posts">>();
    expectTypeOf(cast(users.age, Column.text())).toEqualTypeOf<Expr<string | null, "users">>();
  });

  check("in a query", () => {
    const q = db
      .select({ about: coalesce(users.bio, users.name), views: coalesce(posts.views, 0) })
      .from(users)
      .leftJoin(posts, eq(users.id, posts.authorId))
      .orderBy(asc(users.age, { nulls: "last" }));
    expectTypeOf<Success<ReturnType<typeof q.asEffect>>>().toEqualTypeOf<
      ReadonlyArray<{ readonly about: string; readonly views: number | null }>
    >();
  });
};
