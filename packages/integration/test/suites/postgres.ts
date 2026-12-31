/**
 * Postgres-only features, run on PGlite and on a real server: enum and
 * domain types, functions and triggers, uuid / varchar / bigint columns,
 * jsonb operators, case-sensitive LIKE, and concurrent migrators.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  Database,
  eq,
  inArray,
  Index,
  like,
  min,
  ne,
  sql,
} from "@thomasfosterau/effect-orm";
import {
  Catalog,
  Column,
  Function,
  Migrator,
  Plpgsql,
  Policy,
  Statistics,
  Table,
  Trigger,
  Type,
} from "@thomasfosterau/effect-orm-pg";
import type { BugId } from "../bugs.ts";
import {
  type Env,
  failure,
  type Harness,
  rawQuery,
  run,
  test as registerTest,
  TIMEOUT,
  plain,
} from "../harness.ts";
import * as Array from "effect/Array";

/** Everything that can be declared over a generated column whose expression is `expression`. */
const recomputedItems = (expression: string) => {
  const items = Table.rowLevelSecurity(
    Table.make(
      "recomputed_items",
      {
        id: Column.integer().primaryKey(),
        owner: Column.text(),
        title: Column.text(),
        slug: Column.text().unique().comment("From the title").generatedAlwaysAs(expression),
      },
      (table) => [
        Constraint.unique("recomputed_items_owner_slug").on(table.owner, table.slug),
        Constraint.check("recomputed_items_slug_check", ne(table.slug, "")),
        Constraint.check("recomputed_items_title_check", ne(table.title, "")),
      ],
    ),
  );
  return Database.make("recomputed", {
    items,
    bySlug: Index.make("recomputed_items_slug_idx", items, [items.slug]),
    lower: Index.make("recomputed_items_lower_idx", items, [sql`lower(${items.slug})`]),
    byTitle: Index.make("recomputed_items_title_idx", items, [items.title]),
    stats: Statistics.make("recomputed_items_stats", items, [items.owner, items.slug]),
    policy: Policy.make("recomputed_items_policy", items, {
      using: (target) => ne(target.slug, "hidden"),
    }),
    trigger: Trigger.make(
      "recomputed_items_touch",
      {
        table: items,
        timing: "AFTER",
        events: ["UPDATE"],
        when: ({ NEW, OLD }) => ne(NEW.slug, OLD.slug),
      },
      ({ NEW }) => Plpgsql.block([Plpgsql.return(NEW)]),
    ),
  });
};

const recomputedKey = (expression: string) =>
  Database.make("recomputed_key", {
    codes: Table.make("recomputed_codes", {
      title: Column.text(),
      code: Column.text().primaryKey().generatedAlwaysAs(expression),
    }),
  });

export const postgresOnly = (h: Harness) => {
  const status = Type.enum("ticket_status", ["open", "in_progress", "closed"]);
  const email = Type.domain("email_address", "text", Schema.String, {
    check: "VALUE ~ '^[^@]+@[^@]+$'",
  });
  const touch = Function.trigger(
    "tickets_touch",
    `BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END`,
  );
  const tickets = Table.make("tickets", {
    id: Column.uuid().primaryKey().defaultSql(Column.randomUuidSql),
    code: Column.varchar(8).unique(),
    status: Column.enumOf(status).default("open"),
    reporter: Column.domainOf(email),
    createdAt: Column.timestamp().named("created_at").defaultSql(Column.nowSql),
    updatedAt: Column.timestamp().named("updated_at").nullable(),
  });
  const ticketsTouch = Trigger.make("tickets_touch", {
    table: tickets,
    timing: "BEFORE",
    events: ["UPDATE"],
    function: touch,
  });
  const slugify = Function.make("slugify", {
    args: "input text",
    returns: "text",
    language: "sql",
    volatility: "IMMUTABLE",
    body: "SELECT lower(regexp_replace(input, '[^a-zA-Z0-9]+', '-', 'g'))",
  });
  const docs = Table.make("docs", {
    id: Column.integer().autoIncrement(),
    data: Column.jsonb(Schema.Struct({ labels: Schema.Array(Schema.String) })).default({
      labels: [],
    }),
  });
  /** int8 in a table of its own: see known bug B3. */
  const scores = Table.make("scores", {
    id: Column.integer().autoIncrement(),
    points: Column.bigint().default(0n),
  });
  const app = Database.make("pgapp", { tickets, touch, ticketsTouch, slugify, docs, scores });

  const test = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    registerTest(
      h,
      name,
      () =>
        Effect.gen(function* () {
          yield* Migrator.apply(app);
          return yield* transform(yield* Client.make(app));
        }),
      bugs,
    );

  describe("postgres types and objects", () => {
    test("uuid primary keys from gen_random_uuid()", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(tickets)
          .values([
            { code: "A-1", reporter: "a@x.io" },
            { code: "A-2", reporter: "b@x.io" },
          ])
          .returning({ id: tickets.id });
        expect(Array.getUnsafe(rows, 0).id).toMatch(/^[0-9a-f-]{36}$/);
        expect(Array.getUnsafe(rows, 0).id).not.toBe(Array.getUnsafe(rows, 1).id);
        const found = yield* db
          .select({ code: tickets.code })
          .from(tickets)
          .where(eq(tickets.id, Array.getUnsafe(rows, 1).id))
          .one();
        expect(found.code).toBe("A-2");
      }));

    test("enum columns: defaults, filters, and values the type rejects", (db) =>
      Effect.gen(function* () {
        yield* db.insert(tickets).values([
          { code: "E-1", reporter: "a@x.io" },
          { code: "E-2", reporter: "a@x.io", status: "closed" },
        ]);
        const rows = yield* db
          .select({ code: tickets.code, status: tickets.status })
          .from(tickets)
          .where(inArray(tickets.status, ["open", "in_progress"]));
        expect(rows).toEqual([{ code: "E-1", status: "open" }]);
        const err = yield* failure(
          rawQuery(`INSERT INTO tickets (code, reporter, status) VALUES ('E-3', 'a@x.io', 'nope')`),
        );
        expect(err._tag).toBe("SqlError");
      }));

    test("domain CHECK constraints are enforced by the database", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(tickets).values({ code: "D-1", reporter: "not-an-email" }),
        );
        expect(err._tag).toBe("CheckViolation");
      }));

    test("varchar(n) lengths are checked on encode, and by the database", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(tickets).values({ code: "TOO-LONG-CODE", reporter: "a@x.io" }),
        );
        expect(err._tag).toBe("EncodeError");
        const raw = yield* failure(
          rawQuery(`INSERT INTO tickets (code, reporter) VALUES ('TOO-LONG-CODE', 'a@x.io')`),
        );
        expect(raw._tag).toBe("SqlError");
      }));

    test("trigger functions run on update", (db) =>
      Effect.gen(function* () {
        const [target] = yield* db
          .insert(tickets)
          .values({ code: "T-1", reporter: "a@x.io" })
          .returning();
        assert.isDefined(target);
        expect(plain(target.updatedAt)).toBeNull();
        const [input] = yield* db
          .update(tickets)
          .set({ status: "in_progress" })
          .where(eq(tickets.code, "T-1"))
          .returning({ updatedAt: tickets.updatedAt });
        assert.isDefined(input);
        expect(plain(input.updatedAt)).not.toBeNull();
        expect(DateTime.isDateTime(plain(input.updatedAt))).toBe(true);
      }));

    registerTest(h, "a trigger's function is created even when only the trigger is declared", () =>
      Effect.gen(function* () {
        // Like an enum used by a column, the function is a dependency of the trigger.
        const lonely = Database.make("lonely", { tickets, ticketsTouch });
        yield* Migrator.apply(lonely);
        const fns = yield* rawQuery(`SELECT 1 FROM pg_proc WHERE proname = 'tickets_touch'`);
        expect(fns).toHaveLength(1);
      }),
    );

    registerTest(
      h,
      "verify reads identity, generated and foreign-key columns back without differences",
      () =>
        Effect.gen(function* () {
          // `attidentity`, `attgenerated`, `contype` and the foreign-key
          // actions are `"char"`; read without a cast, the binary protocol
          // hands back a NUL byte for an empty one.
          const owners = Table.make("verify_owners", {
            id: Column.integer().identity().primaryKey(),
            name: Column.text(),
            shout: Column.text().nullable().generatedAlwaysAs("upper(name)"),
          });
          const pets = Table.make("verify_pets", {
            id: Column.integer().primaryKey(),
            ownerId: Column.integer()
              .named("owner_id")
              .references(() => owners.id, { onDelete: "cascade" }),
          });
          const verified = Database.make("verified", { owners, pets });
          yield* Migrator.apply(verified);
          // The harness puts each test in its own schema, which the declaration
          // doesn't name, and test files running at the same time have objects of
          // their own in the shared database; this test is about how columns are read.
          const { differences } = yield* Catalog.verify(verified);
          expect(
            differences.filter(
              (difference) =>
                !difference.startsWith("table ") &&
                (difference.includes("verify_") ||
                  !difference.endsWith("in the database, but not declared")),
            ),
          ).toEqual([]);
        }),
    );

    registerTest(
      h,
      "changing a generated column's expression keeps what is declared over the column",
      () =>
        Effect.gen(function* () {
          const client = yield* SqlClient.SqlClient;
          const defined = client<{ kind: string; name: string }>`
            SELECT 'index' AS kind, indexname::text AS name FROM pg_indexes
              WHERE tablename = 'recomputed_items' AND schemaname = current_schema()
            UNION ALL SELECT 'constraint', conname::text FROM pg_constraint
              WHERE conrelid = 'recomputed_items'::regclass
            UNION ALL SELECT 'statistics', stxname::text FROM pg_statistic_ext
              WHERE stxrelid = 'recomputed_items'::regclass
            UNION ALL SELECT 'policy', polname::text FROM pg_policy
              WHERE polrelid = 'recomputed_items'::regclass
            UNION ALL SELECT 'trigger', tgname::text FROM pg_trigger
              WHERE tgrelid = 'recomputed_items'::regclass
            UNION ALL SELECT 'comment', description FROM pg_description
              WHERE objoid = 'recomputed_items'::regclass AND objsubid > 0
            ORDER BY 1, 2`;
          yield* Migrator.apply(recomputedItems("lower(title)"));
          const before = yield* defined;
          expect(before.length).toBeGreaterThan(10);
          const plan = yield* Migrator.apply(recomputedItems("upper(title)"));
          expect(yield* defined).toEqual(before);
          expect(plan.recreated).not.toContain("index:recomputed_items_title_idx");
          expect(plan.statements.join("\n")).not.toContain("recomputed_items_title_check");
        }),
    );

    registerTest(h, "a generated column in the primary key can be recomputed", () =>
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* Migrator.apply(recomputedKey("lower(title)"));
        yield* client`INSERT INTO recomputed_codes (title) VALUES ('Ab')`;
        yield* Migrator.apply(recomputedKey("upper(title)"));
        expect(yield* client`SELECT code FROM recomputed_codes`).toEqual([{ code: "AB" }]);
        expect(
          yield* client`SELECT conname::text AS name FROM pg_constraint
            WHERE conrelid = 'recomputed_codes'::regclass AND contype = 'p'`,
        ).toEqual([{ name: "recomputed_codes_pkey" }]);
      }),
    );

    test("SQL functions are callable from raw expressions", (db) =>
      Effect.gen(function* () {
        yield* db.insert(tickets).values({ code: "F-1", reporter: "a@x.io" });
        const row = yield* db
          .select({ slug: sql`slugify(${"Hello, World!"})`.as(Schema.String) })
          .from(tickets)
          .one();
        expect(row.slug).toBe("hello-world-");
      }));

    test("jsonb operators through sql``", (db) =>
      Effect.gen(function* () {
        yield* db
          .insert(docs)
          .values([{ data: { labels: ["bug", "ui"] } }, { data: { labels: ["docs"] } }]);
        const rows = yield* db
          .select({ id: docs.id })
          .from(docs)
          .where(sql`${docs.data} -> 'labels' ? ${"bug"}`.as(Schema.Boolean));
        expect(rows).toEqual([{ id: 1 }]);
      }));

    test("bigint columns hold values past 2^31", (db) =>
      Effect.gen(function* () {
        yield* db.insert(scores).values([{ points: 3_000_000_000n }, { points: -1n }]);
        const rows = yield* db.select({ points: scores.points }).from(scores).orderBy(scores.id);
        expect(rows).toEqual([{ points: 3_000_000_000n }, { points: -1n }]);
      }));

    test("bigint columns are exact past 2^53, as values and in filters", (db) =>
      Effect.gen(function* () {
        const big = 9_007_199_254_740_993n; // 2^53 + 1
        yield* db.insert(scores).values([{ points: big }, { points: -big }]);
        const rows = yield* db
          .select({ points: scores.points })
          .from(scores)
          .where(eq(scores.points, big));
        expect(rows).toEqual([{ points: big }]);
        const [lowest] = yield* db.select({ m: min(scores.points) }).from(scores);
        expect(plain(lowest)).toEqual({ m: -big });
      }));

    test("LIKE is case-sensitive on Postgres", (db) =>
      Effect.gen(function* () {
        yield* db.insert(tickets).values({ code: "Abc", reporter: "a@x.io" });
        expect(yield* db.select().from(tickets).where(like(tickets.code, "abc"))).toEqual([]);
        expect(yield* db.select().from(tickets).where(like(tickets.code, "Abc"))).toHaveLength(1);
      }));

    test("timestamptz round-trips regardless of the session time zone", (db) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2024-06-30T23:30:00.250Z");
        // One transaction, so the setting applies to the connection the queries use.
        const row = yield* db.transaction(
          Effect.gen(function* () {
            const client = yield* SqlClient.SqlClient;
            yield* client.unsafe(`SET LOCAL TIME ZONE 'Australia/Sydney'`);
            yield* db.insert(tickets).values({ code: "Z-1", reporter: "a@x.io", createdAt: at });
            const zone = yield* client.unsafe<{ tz: string }>(
              `SELECT current_setting('TimeZone') AS tz`,
            );
            expect(Array.getUnsafe(zone, 0).tz).toBe("Australia/Sydney");
            return yield* db.select({ at: tickets.createdAt }).from(tickets).one();
          }),
        );
        expect(DateTime.formatIso(row.at)).toBe("2024-06-30T23:30:00.250Z");
      }));
  });

  describe.runIf(h.name === "postgres")("on Postgres", () => {
    describe("postgres server", () => {
      it.live(
        "concurrent migrators serialise on the advisory lock: one applies, the other has nothing to do",
        () =>
          run(
            h,
            Effect.gen(function* () {
              const plans = yield* Effect.all([Migrator.apply(app), Migrator.apply(app)], {
                concurrency: 2,
              });
              const applied = plans.filter((plan) =>
                Array.isReadonlyArrayNonEmpty(plan.statements),
              );
              expect(applied).toHaveLength(1);
              expect(yield* Migrator.history(app)).toHaveLength(1);
            }),
          ),
        TIMEOUT,
      );
    });
  });
};
