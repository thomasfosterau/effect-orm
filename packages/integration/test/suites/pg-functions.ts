/**
 * Typed functions and trigger functions (issue #83): PL/pgSQL and SQL
 * bodies built from typed statements, run on PGlite and a real server.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Database,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  ne,
  Query,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import type * as Expr from "@thomasfosterau/effect-orm/Expr";
import { Column, Function, Migrator, Plpgsql, Trigger } from "@thomasfosterau/effect-orm-pg";
import {
  type Env,
  failure,
  type Harness,
  rawQuery,
  rootCause,
  test as registerTest,
  plain,
} from "../harness.ts";

const unbound = Query.unbound;

/** The innermost error's message and code, however the driver nests it. */
const pgError = rootCause;

const plus = (expr: Expr.Expr<number>, second: Expr.Expr<number> | number) =>
  sql`${expr} + ${second}`.as(Schema.Int);

export const postgresFunctions = (h: Harness) => {
  const now = sql`now()`.as(Schema.DateTimeUtcFromDate);

  const posts = Table.make("posts", {
    id: Column.integer().primaryKey(),
    title: Column.text(),
    slug: Column.text().nullable(),
    edits: Column.integer().default(0),
    locked: Column.boolean().default(false),
    updatedAt: Column.timestamp().named("updated_at").nullable(),
  });
  const postLog = Table.make("post_log", {
    id: Column.integer().autoIncrement(),
    postId: Column.integer().named("post_id"),
    action: Column.text(),
    detail: Column.text().nullable(),
  });
  const stock = Table.make("stock", {
    itemId: Column.integer().named("item_id").primaryKey(),
    quantity: Column.integer(),
  });
  const tags = Table.make("tags", { name: Column.text().primaryKey() });

  const slugify = Function.make(
    "slugify",
    {
      args: { input: Column.text() },
      returns: Column.text(),
      volatility: "immutable",
      strict: true,
      parallel: "safe",
    },
    ({ input }) =>
      Function.sql(
        sql`trim(both '-' from lower(regexp_replace(${input}, '[^a-zA-Z0-9]+', '-', 'g')))`.as(
          Schema.String,
        ),
      ),
  );

  // Declared with its trigger; uses the SQL function above.
  const touch = Trigger.make(
    "posts_touch",
    {
      table: posts,
      timing: "BEFORE",
      events: ["INSERT", "UPDATE"],
      dependsOn: [slugify],
    },
    ({ NEW }) =>
      Plpgsql.block([
        Plpgsql.assign(NEW.updatedAt, now),
        Plpgsql.assign(NEW.slug, slugify({ input: NEW.title })),
        Plpgsql.return(NEW),
      ]),
  );

  // A BEFORE UPDATE trigger: counts edits, refuses locked posts, and skips
  // updates that change nothing (RETURN NULL).
  const guard = Trigger.make(
    "posts_guard",
    {
      table: posts,
      timing: "BEFORE",
      events: ["UPDATE"],
      when: ({ NEW, OLD }) => ne(NEW.title, OLD.title),
    },
    ({ NEW, OLD }) =>
      Plpgsql.block([
        Plpgsql.if(OLD.locked, [
          Plpgsql.raise.exception`post ${OLD.id} is locked`.with({
            errcode: "P0001",
            hint: "unlock it first",
          }),
        ]),
        Plpgsql.assign(NEW.edits, plus(OLD.edits, 1)),
        Plpgsql.return(NEW),
      ]),
  );

  const audit = Function.trigger(
    "posts_audit",
    { table: posts, events: ["INSERT", "UPDATE", "DELETE"] },
    (target) =>
      Plpgsql.block([
        Plpgsql.onEvent(target, {
          INSERT: ({ NEW }) => [
            unbound.insert(postLog).values({ postId: NEW.id, action: "created" }),
          ],
          UPDATE: ({ NEW, OLD }) => [
            Plpgsql.if(ne(NEW.title, OLD.title), [
              unbound
                .insert(postLog)
                .values({ postId: NEW.id, action: "renamed", detail: OLD.title }),
            ]),
          ],
          DELETE: ({ OLD }) => [
            unbound.insert(postLog).values({ postId: OLD.id, action: "deleted" }),
          ],
        }),
        Plpgsql.return(Option.none()),
      ]),
  );
  const auditTrigger = Trigger.make("posts_audit", {
    table: posts,
    timing: "AFTER",
    events: ["INSERT", "UPDATE", "DELETE"],
    function: audit,
  });

  // A variable named like a column, defaults, INTO, IF / ELSIF, RAISE.
  const reserve = Function.make(
    "reserve",
    {
      args: { item: Column.integer(), wanted: Column.integer().default(1) },
      returns: Column.integer(),
    },
    ({ item, wanted }) =>
      Plpgsql.block({ declare: { quantity: Column.integer().nullable() } }, ({ quantity }) => [
        Plpgsql.into(
          unbound
            .select({ quantity: stock.quantity })
            .from(stock)
            .where(eq(stock.itemId, item))
            .for("update"),
          { quantity },
        ),
        Plpgsql.if(isNull(quantity), [
          Plpgsql.raise.exception`no stock for item ${item}`.with({ errcode: "P0002" }),
        ]).elsif(lt(quantity, wanted), [
          Plpgsql.raise.notice`only ${quantity} of ${wanted} left`,
          Plpgsql.return(0),
        ]),
        unbound
          .update(stock)
          .set({ quantity: sql`${stock.quantity} - ${wanted}`.as(Schema.Int) })
          .where(eq(stock.itemId, item)),
        Plpgsql.return(wanted),
      ]),
  );

  // Loops, CASE, EXIT and CONTINUE.
  const collatz = Function.make(
    "collatz_steps",
    { args: { n: Column.integer() }, returns: Column.integer(), volatility: "immutable" },
    ({ n: expr }) =>
      Plpgsql.block(
        { declare: { x: Column.integer().nullable(), steps: Column.integer().default(0) } },
        ({ x: item, steps }) => [
          Plpgsql.assign(item, expr),
          Plpgsql.while(gt(item, 1), [
            Plpgsql.case(sql`${item} % 2`.as(Schema.Int))
              .when(0, [Plpgsql.assign(item, sql`${item} / 2`.as(Schema.Int))])
              .else([Plpgsql.assign(item, sql`3 * ${item} + 1`.as(Schema.Int))]),
            Plpgsql.assign(steps, plus(steps, 1)),
          ]),
          Plpgsql.return(steps),
        ],
      ),
  );
  const oddSum = Function.make(
    "odd_sum",
    { args: { n: Column.integer() }, returns: Column.integer(), volatility: "immutable" },
    ({ n: expr }) =>
      Plpgsql.block({ declare: { total: Column.integer().default(0) } }, ({ total }) => [
        Plpgsql.for({ from: 1, to: expr }, (item) => [
          Plpgsql.continue({ when: eq(sql`${item} % 2`.as(Schema.Int), 0) }),
          Plpgsql.assign(total, plus(total, item)),
        ]),
        Plpgsql.loop([Plpgsql.exit({ when: gt(total, -1) })]),
        Plpgsql.return(total),
      ]),
  );
  const totalEdits = Function.make(
    "total_edits",
    { returns: Column.integer(), volatility: "stable" },
    () =>
      Plpgsql.block({ declare: { total: Column.integer().default(0) } }, ({ total }) => [
        Plpgsql.forEach(unbound.select({ edits: posts.edits }).from(posts), (row) => [
          Plpgsql.assign(total, plus(total, row.edits)),
        ]),
        Plpgsql.return(total),
      ]),
  );

  // Exception handlers, INSERT ... RETURNING INTO, FOUND and ROW_COUNT.
  const addTag = Function.make(
    "add_tag",
    { args: { name: Column.text() }, returns: Column.boolean() },
    ({ name }) =>
      Plpgsql.block(
        {
          declare: { inserted: Column.text().nullable() },
          exception: { unique_violation: [Plpgsql.return(false)] },
        },
        ({ inserted }) => [
          Plpgsql.into(unbound.insert(tags).values({ name }).returning({ name: tags.name }), {
            name: inserted,
          }),
          Plpgsql.return(isNotNull(inserted)),
        ],
      ),
  );
  const lockAll = Function.make(
    "lock_all",
    {
      returns: Column.integer(),
      security: "definer",
      set: { lock_timeout: "5s" },
      cost: 50,
    },
    () =>
      Plpgsql.block({ declare: { n: Column.integer().default(0) } }, ({ n: node }) => [
        unbound.update(posts).set({ locked: true }).where(eq(posts.locked, false)),
        Plpgsql.rowCount(node),
        Plpgsql.if(Plpgsql.found, [Plpgsql.return(node)]),
        Plpgsql.return(-1),
      ]),
  );

  const app = Database.make(
    "app",
    posts,
    postLog,
    stock,
    tags,
    slugify,
    touch,
    guard,
    audit,
    auditTrigger,
    reserve,
    collatz,
    oddSum,
    totalEdits,
    addTag,
    lockAll,
  );

  const test = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
  ) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        return yield* transform(yield* Client.make(app));
      }),
    );

  describe("typed functions and triggers", () => {
    test("trigger functions see typed NEW / OLD, per event", (db) =>
      Effect.gen(function* () {
        yield* db.insert(posts).values({ id: 1, title: "Hello, World!" });
        const created = yield* db
          .select({ slug: posts.slug, at: posts.updatedAt })
          .from(posts)
          .one();
        expect(plain(created.slug)).toBe("hello-world");
        expect(created.at).not.toBeNull();

        yield* db.update(posts).set({ title: "Hello again" }).where(eq(posts.id, 1));
        // Same title: the guard's WHEN skips it, so edits stays at 1.
        yield* db.update(posts).set({ title: "Hello again" }).where(eq(posts.id, 1));
        const updated = yield* db
          .select({ slug: posts.slug, edits: posts.edits })
          .from(posts)
          .one();
        expect(plain(updated)).toEqual({ slug: "hello-again", edits: 1 });

        yield* db.deleteFrom(posts).where(eq(posts.id, 1));
        const log = yield* db
          .select({ action: postLog.action, detail: postLog.detail })
          .from(postLog)
          .orderBy(postLog.id);
        expect(plain(log)).toEqual([
          { action: "created", detail: null },
          { action: "renamed", detail: "Hello, World!" },
          { action: "deleted", detail: null },
        ]);
      }));

    test("RAISE EXCEPTION reaches the client with its SQLSTATE", (db) =>
      Effect.gen(function* () {
        yield* db.insert(posts).values({ id: 1, title: "Draft", locked: true });
        const err = pgError(
          yield* failure(db.update(posts).set({ title: "Final" }).where(eq(posts.id, 1))),
        );
        expect(err.message).toBe("post 1 is locked");
        expect(err.code).toEqual(Option.some("P0001"));
      }));

    test("functions are called with named, typed arguments", (db) =>
      Effect.gen(function* () {
        yield* db.insert(stock).values({ itemId: 7, quantity: 3 });
        const got = yield* db
          .select({ two: reserve({ item: 7, wanted: 2 }), one: reserve({ item: stock.itemId }) })
          .from(stock)
          .one();
        expect(got).toEqual({ two: 2, one: 1 });
        const none = yield* db
          .select({ n: reserve({ item: 7, wanted: 5 }) })
          .from(stock)
          .one();
        expect(none.n).toBe(0);
        expect(yield* db.select({ q: stock.quantity }).from(stock).one()).toEqual({ q: 0 });
        const err = pgError(yield* failure(db.select({ n: reserve({ item: 8 }) }).from(stock)));
        expect(err).toEqual({ message: "no stock for item 8", code: Option.some("P0002") });

        yield* db.insert(posts).values({ id: 1, title: "A B" });
        const found = yield* db
          .select({ id: posts.id })
          .from(posts)
          .where(eq(slugify({ input: posts.title }), "a-b"));
        expect(found).toEqual([{ id: 1 }]);
      }));

    test("loops, CASE, EXIT and CONTINUE", (db) =>
      Effect.gen(function* () {
        yield* db.insert(posts).values([
          { id: 1, title: "a" },
          { id: 2, title: "b" },
        ]);
        yield* db.update(posts).set({ title: "c" }).where(eq(posts.id, 1));
        const oneResult = yield* db
          .select({ c: collatz({ n: 6 }), s: oddSum({ n: 5 }), t: totalEdits() })
          .from(posts)
          .limit(1)
          .one();
        expect(oneResult).toEqual({ c: 8, s: 9, t: 1 });
      }));

    test("exception handlers, RETURNING INTO, FOUND and ROW_COUNT", (db) =>
      Effect.gen(function* () {
        yield* db.insert(stock).values({ itemId: 1, quantity: 1 });
        const oneResult = yield* db
          .select({ a: addTag({ name: "orm" }) })
          .from(stock)
          .one();
        expect(oneResult.a).toBe(true);
        const again = yield* db
          .select({ a: addTag({ name: "orm" }) })
          .from(stock)
          .one();
        expect(again.a).toBe(false);

        yield* db.insert(posts).values([
          { id: 1, title: "a" },
          { id: 2, title: "b" },
        ]);
        expect((yield* db.select({ n: lockAll() }).from(stock).one()).n).toBe(2);
        // Nothing left to lock: FOUND is false.
        expect((yield* db.select({ n: lockAll() }).from(stock).one()).n).toBe(-1);
      }));

    test("SECURITY DEFINER, SET and COST reach the catalog", () =>
      Effect.gen(function* () {
        const rows = yield* rawQuery<{
          proname: string;
          prosecdef: boolean;
          proconfig: Option.Option<ReadonlyArray<string>>;
          procost: number | string;
          proisstrict: boolean;
          proparallel: string;
          provolatile: string;
        }>(
          `SELECT proname, prosecdef, proconfig, procost::float8 AS procost, proisstrict, proparallel, provolatile
           FROM pg_proc WHERE proname IN ('lock_all', 'slugify') ORDER BY proname`,
        );
        expect(rows.map((row) => ({ ...row, procost: Number(row.procost) }))).toEqual([
          {
            proname: "lock_all",
            prosecdef: true,
            proconfig: ["lock_timeout=5s"],
            procost: 50,
            proisstrict: false,
            proparallel: "u",
            provolatile: "v",
          },
          {
            proname: "slugify",
            prosecdef: false,
            proconfig: null,
            procost: 100,
            proisstrict: true,
            proparallel: "s",
            provolatile: "i",
          },
        ]);
      }));

    test("a changed body is replaced in place, keeping its trigger", (db) =>
      Effect.gen(function* () {
        const audit2 = Function.trigger(
          "posts_audit",
          { table: posts, events: ["INSERT", "UPDATE", "DELETE"] },
          () =>
            Plpgsql.block([
              unbound.insert(postLog).values({ postId: 0, action: "changed" }),
              Plpgsql.return(Option.none()),
            ]),
        );
        const app2 = Database.make(
          "app",
          posts,
          postLog,
          stock,
          tags,
          slugify,
          touch,
          guard,
          audit2,
          Trigger.make("posts_audit", {
            table: posts,
            timing: "AFTER",
            events: ["INSERT", "UPDATE", "DELETE"],
            function: audit2,
          }),
          reserve,
          collatz,
          oddSum,
          totalEdits,
          addTag,
          lockAll,
        );
        const plan = yield* Migrator.apply(app2);
        expect(plan.statements).toEqual([
          expect.stringMatching(/^CREATE OR REPLACE FUNCTION "posts_audit"\(\)/),
        ]);
        yield* db.insert(posts).values({ id: 1, title: "x" });
        expect(yield* db.select({ a: postLog.action }).from(postLog)).toEqual([{ a: "changed" }]);
      }));
  });
};
