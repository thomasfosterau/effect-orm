/**
 * Type-level tests for typed functions and PL/pgSQL bodies (issue #83),
 * checked by `vp check` (the runtime body is empty).
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { eq, Query, sql, Table } from "@thomasfosterau/effect-orm";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column, Function, Plpgsql, Trigger } from "@thomasfosterau/effect-orm-pg";
import {
  Column as SqliteColumn,
  Trigger as SqliteTrigger,
} from "@thomasfosterau/effect-orm-sqlite";

const unbound = Query.unbound;

const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  body: Column.text().nullable(),
});
const comments = Table.make("comments", {
  id: Column.integer().primaryKey(),
  postId: Column.integer().named("post_id"),
});

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("function types", () => {
  it("compiles", () => {});
});

export const functionTypeTests = () => {
  check("arguments are typed expressions, calls are typed expressions", () => {
    const typedFunction = Function.make(
      "f",
      { args: { a: Column.integer(), b: Column.text().nullable() }, returns: Column.text() },
      ({ a: firstExpr, b: secondExpr }) => {
        expectTypeOf(firstExpr).toEqualTypeOf<Expr<number>>();
        expectTypeOf(secondExpr).toEqualTypeOf<Expr<Option.Option<string>>>();
        return Plpgsql.block([Plpgsql.return("x")]);
      },
    );
    expectTypeOf(typedFunction({ a: posts.id, b: Option.none() })).toEqualTypeOf<
      Expr<string, "posts" | PostgresOnly>
    >();
    expectTypeOf(typedFunction({ a: 1, b: "x" })).toEqualTypeOf<Expr<string, PostgresOnly>>();
    // @ts-expect-error a is a number
    typedFunction({ a: "1", b: Option.none() });
    // @ts-expect-error b is required
    typedFunction({ a: 1 });
    // @ts-expect-error b is an Option<string>, not a number
    typedFunction({ a: 1, b: posts.id });
  });

  check("arguments with a default are optional", () => {
    const typedFunction = Function.make(
      "f",
      { args: { a: Column.integer().default(1) }, returns: Column.integer() },
      ({ a: expr }) => Function.sql(expr),
    );
    expectTypeOf(typedFunction()).toEqualTypeOf<Expr<number, PostgresOnly>>();
    expectTypeOf(typedFunction({ a: 2 })).toEqualTypeOf<Expr<number, PostgresOnly>>();
  });

  check("a body's RETURN is checked against `returns`", () => {
    Function.make("ok", { returns: Column.integer() }, () =>
      Plpgsql.block([
        Plpgsql.if(eq(sql`1`.as(Schema.Int), 1), [Plpgsql.return(1)]),
        Plpgsql.return(2),
      ]),
    );
    // @ts-expect-error returns a string from an integer function
    Function.make("bad", { returns: Column.integer() }, () => Plpgsql.block([Plpgsql.return("x")]));
    Function.make("bad2", { returns: Column.integer() }, () =>
      // @ts-expect-error a nested RETURN counts too
      Plpgsql.block([Plpgsql.if(eq(sql`1`.as(Schema.Int), 1), [Plpgsql.return("x")])]),
    );
    // A nullable return type takes NULL; a NOT NULL one does not.
    Function.make("n", { returns: Column.integer().nullable() }, () =>
      Plpgsql.block([Plpgsql.return(Option.none())]),
    );
    Function.make("nn", { returns: Column.integer() }, () =>
      // @ts-expect-error integer is NOT NULL
      Plpgsql.block([Plpgsql.return(Option.none())]),
    );
  });

  check("variables need a default unless nullable, and assignments are typed", () => {
    Plpgsql.block(
      { declare: { n: Column.integer().default(0), s: Column.text().nullable() } },
      ({ n: firstVar, s: secondVar }) => {
        expectTypeOf(firstVar).toEqualTypeOf<Function.Var<number>>();
        expectTypeOf(secondVar).toEqualTypeOf<Function.Var<Option.Option<string>>>();
        return [
          Plpgsql.assign(firstVar, 1),
          Plpgsql.assign(secondVar, Option.none()),
          // @ts-expect-error n is NOT NULL
          Plpgsql.assign(firstVar, Option.none()),
          // @ts-expect-error n is a number
          Plpgsql.assign(firstVar, "1"),
        ];
      },
    );
    // @ts-expect-error a NOT NULL variable without a default
    Plpgsql.block({ declare: { n: Column.integer() } }, () => []);
  });

  check("INTO targets must hold the selected fields", () => {
    Plpgsql.block(
      { declare: { n: Column.integer().nullable(), t: Column.text().nullable() } },
      ({ n: firstVar, t: secondVar }) => [
        Plpgsql.into(unbound.select({ id: posts.id, title: posts.title }).from(posts), {
          id: firstVar,
          title: secondVar,
        }),
        // @ts-expect-error title is a string, n holds numbers
        Plpgsql.into(unbound.select({ title: posts.title }).from(posts), { title: firstVar }),
        // @ts-expect-error every field needs a target
        Plpgsql.into(unbound.select({ id: posts.id, title: posts.title }).from(posts), {
          id: firstVar,
        }),
      ],
    );
  });

  check("loop rows are typed from the query", () => {
    Plpgsql.forEach(unbound.select({ id: posts.id, body: posts.body }).from(posts), (row) => {
      expectTypeOf(row.id).toEqualTypeOf<Expr<number>>();
      expectTypeOf(row.body).toEqualTypeOf<Expr<Option.Option<string>>>();
      return [];
    });
  });

  check("NEW and OLD exist only for the events that have them", () => {
    Function.trigger("t1", { table: posts, events: ["INSERT", "UPDATE"] }, (triggerContext) => {
      expectTypeOf(triggerContext.NEW.title).toEqualTypeOf<Function.Var<string>>();
      // @ts-expect-error INSERT has no OLD
      void triggerContext.OLD;
      return Plpgsql.block([Plpgsql.return(triggerContext.NEW)]);
    });
    Function.trigger("t2", { table: posts, events: ["DELETE"] }, (triggerContext) => {
      expectTypeOf(triggerContext.OLD.title).toEqualTypeOf<Expr<string>>();
      // @ts-expect-error DELETE has no NEW
      void triggerContext.NEW;
      return Plpgsql.block([Plpgsql.return(triggerContext.OLD)]);
    });
    Function.trigger("t3", { table: posts, events: ["INSERT", "DELETE"] }, (target) =>
      Plpgsql.block([
        Plpgsql.onEvent(target, {
          INSERT: ({ NEW }) => [Plpgsql.assign(NEW.body, "new")],
          DELETE: ({ OLD }) => [unbound.insert(comments).values({ id: OLD.id, postId: OLD.id })],
        }),
        Plpgsql.return(Option.none()),
      ]),
    );
    Function.trigger(
      "t4",
      { table: posts, events: ["INSERT"], forEach: "STATEMENT" },
      // @ts-expect-error statement-level triggers have no NEW
      (target) => Plpgsql.block([Plpgsql.return(target.NEW)]),
    );
    Function.trigger("t5", { table: posts, events: ["UPDATE"] }, ({ NEW, OLD }) =>
      Plpgsql.block([
        // @ts-expect-error OLD is read only
        Plpgsql.assign(OLD.title, "x"),
        Plpgsql.return(NEW),
      ]),
    );
    // @ts-expect-error a trigger returns a row or NULL
    Function.trigger("t6", { table: posts, events: ["UPDATE"] }, () =>
      Plpgsql.block([Plpgsql.return(1)]),
    );
  });

  check("a typed trigger function is attached to its table and events only", () => {
    const fn = Function.trigger("t", { table: posts, events: ["INSERT", "UPDATE"] }, ({ NEW }) =>
      Plpgsql.block([Plpgsql.return(NEW)]),
    );
    Trigger.make("ok", { table: posts, timing: "BEFORE", events: ["UPDATE"], function: fn });
    // @ts-expect-error written for posts
    Trigger.make("other", { table: comments, timing: "BEFORE", events: ["UPDATE"], function: fn });
    // @ts-expect-error not written for DELETE
    Trigger.make("del", { table: posts, timing: "BEFORE", events: ["DELETE"], function: fn });
  });

  check("SQLite typed triggers", () => {
    const users = Table.make("users", {
      id: SqliteColumn.integer().autoIncrement(),
      name: SqliteColumn.text(),
    });
    SqliteTrigger.make(
      "u",
      {
        table: users,
        timing: "AFTER",
        event: { update: [users.name] },
        when: ({ NEW, OLD }) => eq(NEW.name, OLD.name),
      },
      ({ NEW }) => {
        expectTypeOf(NEW.name).toEqualTypeOf<Expr<string>>();
        return [];
      },
    );
    SqliteTrigger.make("i", { table: users, timing: "AFTER", event: "INSERT" }, (ctx) => {
      // @ts-expect-error INSERT has no OLD
      void ctx.OLD;
      return [];
    });
  });
};
