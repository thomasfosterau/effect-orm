/**
 * Type-level tests for CASE, COALESCE, NULLIF, CAST, IS DISTINCT FROM,
 * GREATEST / LEAST, row values and ANY / ALL, checked by `vp check` (the runtime body is empty).
 */
import * as Option from "effect/Option";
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
  gt,
  gte,
  inArray,
  isDistinctFrom,
  least,
  nullif,
  row,
  Table,
} from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column, Postgres } from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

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
const notes = Sqlite.Table.make("notes", {
  id: Sqlite.Column.integer(),
  n: Sqlite.Column.integer(),
});
const lite = Database.make("lite", notes);
declare const ldb: Client.Client<typeof lite>;
type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;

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
    expectTypeOf(coalesce(users.bio, users.bio)).toEqualTypeOf<
      Expr<Option.Option<string>, "users">
    >();
    expectTypeOf(coalesce(users.age, posts.views)).toEqualTypeOf<Expr<number, "users" | "posts">>();
    // @ts-expect-error a fallback of another type
    coalesce(users.age, "none");
    // @ts-expect-error an expression of another type
    coalesce(users.age, users.name);
  });

  check("nullif, greatest, least, isDistinctFrom", () => {
    expectTypeOf(nullif(posts.views, 0)).toEqualTypeOf<Expr<Option.Option<number>, "posts">>();
    expectTypeOf(greatest(users.age, 1)).toEqualTypeOf<Expr<number, "users">>();
    expectTypeOf(least(users.age, users.age)).toEqualTypeOf<Expr<Option.Option<number>, "users">>();
    expectTypeOf(isDistinctFrom(users.bio, Option.none())).toEqualTypeOf<Expr<boolean, "users">>();
    expectTypeOf(isDistinctFrom(users.age, posts.views)).toEqualTypeOf<
      Expr<boolean, "users" | "posts">
    >();
    // @ts-expect-error compared with another type
    isDistinctFrom(users.age, "x");
  });

  check("CASE results", () => {
    const heat = caseWhen(gte(posts.views, 100), "hot").when(gte(posts.views, 10), "warm");
    expectTypeOf(heat.else("cold")).toEqualTypeOf<Expr<string, "posts">>();
    expectTypeOf(heat).toExtend<Expr<Option.Option<string>, "posts">>();
    expectTypeOf(caseWhen(gte(posts.views, 1), users.name).else(Option.none())).toEqualTypeOf<
      Expr<Option.Option<string>, "posts" | "users">
    >();
    expectTypeOf(caseOf(users.status).when("a", 1).else(2)).toEqualTypeOf<Expr<number, "users">>();
    // @ts-expect-error results of different types
    caseWhen(gte(posts.views, 1), "a").else(1);
    // @ts-expect-error not a value of the subject's type
    caseOf(users.status).when("c", 1);
  });

  check("cast takes a column type", () => {
    expectTypeOf(cast(posts.views, Column.text())).toEqualTypeOf<Expr<string, "posts">>();
    expectTypeOf(cast(users.age, Column.text())).toEqualTypeOf<
      Expr<Option.Option<string>, "users">
    >();
  });

  check("in a query", () => {
    const selectQuery = db
      .select({ about: coalesce(users.bio, users.name), views: coalesce(posts.views, 0) })
      .from(users)
      .leftJoin(posts, eq(users.id, posts.authorId))
      .orderBy(asc(users.age, { nulls: "last" }));
    expectTypeOf<Success<ReturnType<typeof selectQuery.asEffect>>>().toEqualTypeOf<
      ReadonlyArray<{ readonly about: string; readonly views: Option.Option<number> }>
    >();
  });

  check("row values compare with rows and tuples of their types", () => {
    const key = row(posts.authorId, posts.views);
    expectTypeOf(key).toEqualTypeOf<Expr<readonly [number, number], "posts">>();
    expectTypeOf(row(users.id, users.age)).toEqualTypeOf<
      Expr<Option.Option<readonly [number, Option.Option<number>]>, "users">
    >();
    expectTypeOf(gt(key, [1, 2])).toEqualTypeOf<Expr<boolean, "posts">>();
    eq(key, row(users.id, users.id));
    inArray(row(users.id, users.status), [
      [1, "a"],
      [2, "b"],
    ]);
    // @ts-expect-error the tuple's second value is a number
    gt(key, [1, "2"]);
    // @ts-expect-error a row of two values
    gt(key, [1]);
    // @ts-expect-error "c" is not a status
    inArray(row(users.id, users.status), [[1, "c"]]);
    // @ts-expect-error a row has two or more values
    row(users.id);
    // Row values are portable.
    const lq = ldb
      .select()
      .from(notes)
      .where(gt(row(notes.id, notes.n), [1, 2]));
    expectTypeOf<Run<typeof lq>>().toEqualTypeOf<never>();
  });

  check("ANY and ALL take a one-field subquery or an array (Postgres)", () => {
    const ids = db.select({ id: users.id }).from(users);
    expectTypeOf(eq(posts.authorId, Postgres.any(ids))).toEqualTypeOf<
      Expr<boolean, "posts" | "(Postgres only)">
    >();
    gt(posts.views, Postgres.all(db.select({ age: users.age }).from(users)));
    // @ts-expect-error the subquery's field is text
    eq(posts.authorId, Postgres.any(db.select({ name: users.name }).from(users)));
    // @ts-expect-error one field only
    Postgres.any(db.select({ id: users.id, name: users.name }).from(users));
    const arr = Postgres.array(users.name);
    eq(users.name, Postgres.any(arr));
    // @ts-expect-error an array of text, compared with a number
    eq(users.id, Postgres.any(arr));
    ldb
      .select()
      .from(notes)
      // @ts-expect-error ANY is Postgres only
      .where(eq(notes.id, Postgres.any(ldb.select({ id: notes.n }).from(notes))));
  });
};
