import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Database,
  eq,
  isNull,
  lt,
  ne,
  Query,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import { Column, Function, Migrator, Plpgsql, Trigger } from "../src/index.ts";

const unbound = Query.unbound;

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const now = sql`now()`.as(Schema.DateTimeUtcFromDate);

const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  edits: Column.integer().default(0),
  updatedAt: Column.timestamp().named("updated_at").nullable(),
});

const postLog = Table.make("post_log", {
  id: Column.integer().primaryKey().defaultSql("nextval('post_log_seq')"),
  postId: Column.integer().named("post_id"),
  action: Column.text(),
  detail: Column.text().nullable(),
});

const stock = Table.make("stock", {
  itemId: Column.integer().named("item_id").primaryKey(),
  quantity: Column.integer(),
});

const touch = Trigger.make(
  "posts_touch",
  { table: posts, timing: "BEFORE", events: ["UPDATE"] },
  ({ NEW, OLD }) =>
    Plpgsql.block([
      Plpgsql.assign(NEW.updatedAt, now),
      Plpgsql.assign(NEW.edits, sql`${OLD.edits} + 1`.as(Schema.Int)),
      Plpgsql.return(NEW),
    ]),
);

const audit = Function.trigger(
  "posts_audit",
  { table: posts, events: ["INSERT", "UPDATE", "DELETE"], forEach: "ROW" },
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

const reserve = Function.make(
  "reserve",
  {
    args: { item: Column.integer(), wanted: Column.integer().default(1) },
    returns: Column.integer(),
  },
  ({ item, wanted }) =>
    Plpgsql.block({ declare: { quantity: Column.integer().nullable() } }, ({ quantity }) => [
      Plpgsql.into(
        unbound.select({ quantity: stock.quantity }).from(stock).where(eq(stock.itemId, item)),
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

const slugify = Function.make(
  "slugify",
  { args: { input: Column.text() }, returns: Column.text(), volatility: "immutable", strict: true },
  ({ input }) =>
    Function.sql(sql`lower(regexp_replace(${input}, '[^a-zA-Z0-9]+', '-', 'g'))`.as(Schema.String)),
);

const sumTo = Function.make(
  "sum_to",
  { args: { n: Column.integer() }, returns: Column.integer(), volatility: "immutable" },
  ({ n: expr }) =>
    Plpgsql.block({ declare: { total: Column.integer().default(0) } }, ({ total }) => [
      Plpgsql.for({ from: 1, to: expr }, (item) => [
        Plpgsql.continue({ when: eq(sql`${item} % 2`.as(Schema.Int), 0) }),
        Plpgsql.assign(total, sql`${total} + ${item}`.as(Schema.Int)),
      ]),
      Plpgsql.return(total),
    ]),
);

const totalEdits = Function.make(
  "total_edits",
  { returns: Column.integer(), volatility: "stable" },
  () =>
    Plpgsql.block({ declare: { total: Column.integer().default(0) } }, ({ total }) => [
      Plpgsql.forEach(unbound.select({ edits: posts.edits, id: posts.id }).from(posts), (row) => [
        Plpgsql.assign(total, sql`${total} + ${row.edits}`.as(Schema.Int)),
      ]),
      Plpgsql.return(total),
    ]),
);

const app = Database.make(
  "app",
  posts,
  postLog,
  stock,
  touch,
  audit,
  auditTrigger,
  reserve,
  slugify,
  sumTo,
  totalEdits,
);

const setup = Effect.fn("setup")(function* () {
  const sqlClient = yield* SqlClient.SqlClient;
  yield* sqlClient.unsafe("CREATE SEQUENCE post_log_seq");
  yield* Migrator.apply(app);
  return yield* Client.make(app);
});

const created = (name: string) =>
  run(
    Effect.gen(function* () {
      const plan = yield* Migrator.plan(app);

      return (
        plan.statements.find((statement) =>
          statement.startsWith(`CREATE OR REPLACE FUNCTION "${name}"`),
        ) ?? ""
      );
    }),
  );

describe("PL/pgSQL", () => {
  it.effect("renders typed statements, qualifying arguments and variables", () =>
    Effect.gen(function* () {
      expect(yield* created("reserve"))
        .toBe(`CREATE OR REPLACE FUNCTION "reserve"("item" integer, "wanted" integer DEFAULT 1) RETURNS integer LANGUAGE plpgsql VOLATILE AS $fn$
#variable_conflict use_column
<<_b1>>
DECLARE
  "quantity" integer;
BEGIN
  SELECT "stock"."quantity" AS "quantity" FROM "stock" WHERE "stock"."item_id" = "reserve"."item" INTO "_b1"."quantity";
  IF "_b1"."quantity" IS NULL THEN
    RAISE EXCEPTION 'no stock for item %', "reserve"."item" USING ERRCODE = 'P0002';
  ELSIF "_b1"."quantity" < "reserve"."wanted" THEN
    RAISE NOTICE 'only % of % left', "_b1"."quantity", "reserve"."wanted";
    RETURN 0;
  END IF;
  UPDATE "stock" SET "quantity" = "quantity" - "reserve"."wanted" WHERE "item_id" = "reserve"."item";
  RETURN "reserve"."wanted";
END
$fn$`);
    }),
  );

  it.effect("renders loops with numbered labels and records", () =>
    Effect.gen(function* () {
      expect(yield* created("sum_to")).toContain(`  <<_b2>>
  FOR "i" IN 1.."sum_to"."n" LOOP
    CONTINUE WHEN "_b2"."i" % 2 = 0;
    "_b1"."total" := "_b1"."total" + "_b2"."i";
  END LOOP _b2;`);
      expect(yield* created("total_edits")).toContain(`  DECLARE
    "_r1" record;
  BEGIN
    FOR "_r1" IN SELECT "posts"."edits" AS "edits", "posts"."id" AS "id" FROM "posts" LOOP
      "_b1"."total" := "_b1"."total" + "_r1"."edits";
    END LOOP;
  END;`);
    }),
  );

  it.effect("renders SQL bodies and function options", () =>
    Effect.gen(function* () {
      expect(yield* created("slugify"))
        .toBe(`CREATE OR REPLACE FUNCTION "slugify"("input" text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $fn$
SELECT lower(regexp_replace("slugify"."input", '[^a-zA-Z0-9]+', '-', 'g'))
$fn$`);
    }),
  );

  it.effect("orders functions after the tables their bodies use", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(app);
        const at = (prefix: string) =>
          plan.statements.findIndex((statement) => statement.startsWith(prefix));
        expect(at(`CREATE OR REPLACE FUNCTION "reserve"`)).toBeGreaterThan(
          at(`CREATE TABLE "stock"`),
        );
        expect(at(`CREATE TRIGGER "posts_touch"`)).toBeGreaterThan(
          at(`CREATE OR REPLACE FUNCTION "posts_touch"`),
        );
      }),
    ),
  );

  it("rejects a trigger function attached to another table or event", () => {
    expect(() =>
      Trigger.make("x", {
        table: stock,
        timing: "AFTER",
        events: ["INSERT"],
        // @ts-expect-error written for posts: Trigger.make checks at run time too.
        function: audit,
      }),
    ).toThrow(/written for table posts/);
    const updateOnly = touch.function;
    expect(() =>
      Trigger.make("y", {
        table: posts,
        timing: "BEFORE",
        events: ["DELETE"],
        // @ts-expect-error written for UPDATE: Trigger.make checks at run time too.
        function: updateOnly,
      }),
    ).toThrow(/not written for DELETE/);
  });

  it.effect("runs on PGlite", () =>
    run(
      Effect.gen(function* () {
        const db = yield* setup();
        yield* db.insert(posts).values({ id: 1, title: "Hello World" });
        yield* db.update(posts).set({ title: "Hello again" }).where(eq(posts.id, 1));
        expect(yield* db.select({ edits: posts.edits }).from(posts).one()).toEqual({ edits: 1 });
        yield* db.insert(stock).values({ itemId: 7, quantity: 3 });
        const got = yield* db
          .select({
            a: reserve({ item: 7, wanted: 2 }),
            s: slugify({ input: "A B" }),
            n: sumTo({ n: 5 }),
            t: totalEdits(),
          })
          .from(stock)
          .one();
        expect(got).toEqual({ a: 2, s: "a-b", n: 9, t: 1 });
      }),
    ),
  );
});
