/**
 * Type-level tests for the portable SQL functions, checked by
 * `vp check` (the runtime body is empty).
 */
import * as Option from "effect/Option";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  abs,
  type Client,
  concat,
  Database,
  length,
  lower,
  now,
  position,
  power,
  round,
  substr,
  Table,
  trim,
  upper,
} from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column } from "@thomasfosterau/effect-orm-sqlite";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  bio: Column.text().nullable(),
  age: Column.integer().nullable(),
  score: Column.real(),
});
const posts = Table.make("posts", { id: Column.integer().autoIncrement(), n: Column.integer() });
const app = Database.make("app", { users, posts });
declare const db: Client.Client<typeof app>;

type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;
type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("fn types", () => {
  it("compiles", () => {});
});

export const fnTypeTests = () => {
  check("string functions keep nullability and tables", () => {
    expectTypeOf(lower(users.name)).toEqualTypeOf<Expr<string, "users">>();
    expectTypeOf(upper(users.bio)).toEqualTypeOf<Expr<Option.Option<string>, "users">>();
    expectTypeOf(length(users.bio)).toEqualTypeOf<Expr<Option.Option<number>, "users">>();
    expectTypeOf(trim(users.name)).toEqualTypeOf<Expr<string, "users">>();
    expectTypeOf(trim(users.name, users.bio)).toEqualTypeOf<Expr<Option.Option<string>, "users">>();
    expectTypeOf(substr(users.name, 1, posts.n)).toEqualTypeOf<Expr<string, "users" | "posts">>();
    expectTypeOf(concat(users.name, " ", users.bio)).toEqualTypeOf<
      Expr<Option.Option<string>, "users">
    >();
    expectTypeOf(position(users.name, "a")).toEqualTypeOf<Expr<number, "users">>();
    // @ts-expect-error not a string
    lower(users.age);
    // @ts-expect-error the search is a string
    position(users.name, 1);
  });

  check("number functions", () => {
    expectTypeOf(abs(users.age)).toEqualTypeOf<Expr<Option.Option<number>, "users">>();
    expectTypeOf(round(users.score, 2)).toEqualTypeOf<Expr<number, "users">>();
    expectTypeOf(power(users.score, users.age)).toEqualTypeOf<
      Expr<Option.Option<number>, "users">
    >();
    // @ts-expect-error not a number
    abs(users.name);
    expectTypeOf(now()).toEqualTypeOf<Expr<DateTime.Utc>>();
  });

  check("plain arguments add no tables inside a selection", () => {
    const selectQuery = db
      .select({ t: trim(users.name), r: round(users.score), s: substr(users.name, 2) })
      .from(users);
    expectTypeOf<Requires<ReturnType<typeof selectQuery.asEffect>>>().toEqualTypeOf<never>();
    expectTypeOf<Success<ReturnType<typeof selectQuery.asEffect>>>().toEqualTypeOf<
      ReadonlyArray<{ readonly t: string; readonly r: number; readonly s: string }>
    >();
  });
};
