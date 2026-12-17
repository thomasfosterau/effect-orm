import { plain } from "./plain.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  and,
  Client,
  count,
  desc,
  Dialect,
  eq,
  excluded,
  gt,
  inArray,
  isNull,
  like,
  Snapshot,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import { Ddl } from "../src/index.ts";
import { app, posts, users } from "./schema.ts";
import { type Db, run, runExit } from "./setup.ts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

const seed = (db: Db) =>
  Effect.gen(function* () {
    const [ada, bob] = yield* db
      .insert(users)
      .values([
        { name: "Ada", email: "ada@example.com", isAdmin: true },
        { name: "Bob", email: "bob@example.com", bio: "hi" },
      ])
      .returning();
    assert.isDefined(ada);
    assert.isDefined(bob);
    yield* db.insert(posts).values([
      { authorId: ada.id, title: "Effect", status: "published", meta: { tags: ["fp", "ts"] } },
      { authorId: ada.id, title: "Drizzle", reviewerId: bob.id },
      { authorId: bob.id, title: "Hello", views: 10 },
    ]);
    return { ada: ada, bob: bob };
  });

describe("insert", () => {
  it.effect("returns decoded rows, applying defaults", () =>
    run((db) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(users)
          .values({ name: "Ada", email: "ada@example.com" })
          .returning();
        assert.isDefined(row);
        expect(plain(row)).toMatchObject({ id: 1, name: "Ada", isAdmin: false, bio: null });
        expect(DateTime.isDateTime(row.createdAt)).toBe(true);
      }),
    ),
  );

  it.effect("encodes values through column schemas", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const stored = yield* db.sql.unsafe<{ isAdmin: number; meta: string }>(
          `SELECT "isAdmin", "meta" FROM "users", "posts" WHERE "users"."id" = 1 AND "posts"."id" = 1`,
        );
        expect(stored[0]).toEqual({ isAdmin: 1, meta: '{"tags":["fp","ts"]}' });
      }),
    ),
  );

  it.effect("supports upserts with excluded()", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const [row] = yield* db
          .insert(users)
          .values({ name: "Ada Lovelace", email: "ada@example.com" })
          .onConflictDoUpdate({ target: users.email, set: { name: excluded(users.name) } })
          .returning({ id: users.id, name: users.name });
        expect(row).toEqual({ id: 1, name: "Ada Lovelace" });
        yield* db
          .insert(users)
          .values({ name: "Dup", email: "bob@example.com" })
          .onConflictDoNothing();
        expect(yield* db.select({ n: count() }).from(users).one()).toEqual({ n: 2 });
      }),
    ),
  );

  it.effect("fails with a typed SqlError on constraint violations", () =>
    Effect.gen(function* () {
      const exit = yield* runExit((db) =>
        Effect.gen(function* () {
          yield* seed(db);
          yield* db.insert(users).values({ name: "Ada 2", email: "ada@example.com" });
        }),
      );
      assert(Exit.isFailure(exit));
      expect(String(exit.cause)).toMatch(/SqlError|UniqueViolation|UNIQUE/);
    }),
  );

  it.effect("fails with an EncodeError when a value violates the column schema", () =>
    Effect.gen(function* () {
      const exit = yield* runExit((db) =>
        db
          .insert(posts)
          .values({ authorId: 1.5, title: "bad" })
          .pipe(Effect.catchTag("EncodeError", (e) => Effect.succeed(`encode: ${e.message}`))),
      );
      expect(Exit.isSuccess(exit) && String(exit.value)).toMatch(/^encode:/);
    }),
  );
});

describe("select", () => {
  it.effect("selects whole rows", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.select().from(posts).orderBy(posts.id);
        expect(rows.map((p) => [p.title, p.status, p.meta.tags])).toEqual([
          ["Effect", "published", ["fp", "ts"]],
          ["Drizzle", "draft", []],
          ["Hello", "draft", []],
        ]);
      }),
    ),
  );

  it.effect("selects partial fields with where / orderBy / limit", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .select({ id: posts.id, title: posts.title })
          .from(posts)
          .where(and(gt(posts.views, -1), like(posts.title, "%e%")))
          .orderBy(desc(posts.title))
          .limit(2);
        expect(rows).toEqual([
          { id: 3, title: "Hello" },
          { id: 1, title: "Effect" },
        ]);
      }),
    ),
  );

  it.effect("decodes booleans, json and nullable columns", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const ada = yield* db.select().from(users).where(eq(users.isAdmin, true)).one();
        expect(ada.name).toBe("Ada");
        expect(plain(ada.bio)).toBeNull();
        const none = yield* db.select().from(users).where(eq(users.name, "Nobody")).first();
        expect(Option.isNone(none)).toBe(true);
      }),
    ),
  );

  it.effect("one() fails with NoSuchElementError", () =>
    Effect.gen(function* () {
      const exit = yield* runExit((db) => db.select().from(users).where(eq(users.id, 42)).one());
      expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/NoSuchElementError/);
    }),
  );

  it.effect("inner join nests whole tables by name", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .select()
          .from(posts)
          .innerJoin(users, eq(posts.authorId, users.id))
          .orderBy(posts.id);
        expect(Arr.getUnsafe(rows, 0).users.name).toBe("Ada");
        expect(Arr.getUnsafe(rows, 0).posts.title).toBe("Effect");
      }),
    ),
  );

  it.effect("left join yields null for missing rows", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const reviewer = Table.alias(users, "reviewer");
        const rows = yield* db
          .select({ title: posts.title, reviewer: reviewer.name, author: users })
          .from(posts)
          .innerJoin(users, eq(posts.authorId, users.id))
          .leftJoin(reviewer, eq(posts.reviewerId, reviewer.id))
          .orderBy(posts.id);
        expect(plain(rows.map((r) => [r.title, r.author.name, r.reviewer]))).toEqual([
          ["Effect", "Ada", null],
          ["Drizzle", "Ada", "Bob"],
          ["Hello", "Bob", null],
        ]);
      }),
    ),
  );

  it.effect("nested left-joined table is null when unmatched", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .select({ name: users.name, post: posts })
          .from(users)
          .leftJoin(posts, and(eq(posts.authorId, users.id), eq(posts.views, 999)));
        expect(rows.every((r) => Option.isNone(r.post))).toBe(true);
      }),
    ),
  );

  it.effect("aggregates with groupBy / having", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .select({ author: users.name, posts: count(posts.id) })
          .from(users)
          .leftJoin(posts, eq(posts.authorId, users.id))
          .groupBy(users.id)
          .having(gt(count(posts.id), 1));
        expect(rows).toEqual([{ author: "Ada", posts: 2 }]);
      }),
    ),
  );

  it.effect("raw sql with a schema", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .select({ len: sql`length(${users.name})`.as(Schema.Finite) })
          .from(users)
          .where(inArray(users.name, ["Ada"]));
        expect(rows).toEqual([{ len: 3 }]);
      }),
    ),
  );

  it.effect("surfaces bad data as a DecodeError", () =>
    Effect.gen(function* () {
      const exit = yield* runExit((db) =>
        Effect.gen(function* () {
          yield* seed(db);
          yield* db.sql.unsafe(`UPDATE "posts" SET "status" = 'archived' WHERE "id" = 1`);
          return yield* db
            .select({ status: posts.status })
            .from(posts)
            .pipe(Effect.catchTag("DecodeError", () => Effect.succeed("decode-error" as const)));
        }),
      );
      expect(Exit.isSuccess(exit) && exit.value).toBe("decode-error");
    }),
  );
});

describe("update / delete", () => {
  it.effect("updates with values and expressions", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db
          .update(posts)
          .set({ views: sql`${posts.views} + 1`.as(Schema.Int), status: "published" })
          .where(eq(posts.title, "Hello"))
          .returning({ views: posts.views, status: posts.status });
        expect(rows).toEqual([{ views: 11, status: "published" }]);
      }),
    ),
  );

  it.effect("deletes with returning", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const gone = yield* db
          .deleteFrom(posts)
          .where(isNull(posts.reviewerId))
          .returning({ id: posts.id });
        expect(
          Arr.sort(
            gone.map((r) => r.id),
            Order.Number,
          ),
        ).toEqual([1, 3]);
        yield* db.deleteFrom(posts).all();
        expect(yield* db.select({ n: count() }).from(posts).one()).toEqual({ n: 0 });
      }),
    ),
  );

  it.effect("runs in a transaction and rolls back on failure", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const result = yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.update(users).set({ name: "Changed" }).all();
              return yield* Effect.fail("boom" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(result).toBe("boom");
        const names = yield* db.select({ name: users.name }).from(users).orderBy(users.id);
        expect(names).toEqual([{ name: "Ada" }, { name: "Bob" }]);
      }),
    ),
  );
});

describe("toSQL", () => {
  it.effect("renders sqlite and postgres", () =>
    Effect.gen(function* () {
      const fake = { driver: "sqlite" } as SqlClient.SqlClient;
      const db = yield* Client.make(
        Client.connect(app, { primary: Effect.succeed(fake), dialect: Dialect.sqlite }),
      );
      const q = db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.name, "Ada"), eq(users.isAdmin, true)))
        .limit(5);
      expect(q.toSQL()).toEqual({
        sql: `SELECT "users"."id" AS "c0" FROM "users" WHERE ("users"."name" = ? AND "users"."isAdmin" = ?) LIMIT ?`,
        params: ["Ada", true, 5],
      });
      expect(q.toSQL(Dialect.postgres).sql).toContain(
        `"users"."name" = $1 AND "users"."isAdmin" = $2) LIMIT $3`,
      );
    }),
  );

  it.effect("previews an embedded effect/sql fragment, numbering its parameters", () =>
    Effect.gen(function* () {
      const fake = { driver: "sqlite" } as SqlClient.SqlClient;
      const db = yield* Client.make(
        Client.connect(app, { primary: Effect.succeed(fake), dialect: Dialect.sqlite }),
      );
      const inner = Statement.fragment([
        Statement.literal("lower("),
        Statement.identifier("email"),
        Statement.literal(") = "),
        Statement.parameter("ada@example.com"),
      ]);
      const q = db
        .select({ id: users.id })
        .from(users)
        .where(
          and(eq(users.name, "Ada"), sql`${inner}`.as(Schema.Boolean), eq(users.isAdmin, true)),
        );
      expect(q.toSQL(Dialect.postgres)).toEqual({
        sql: `SELECT "users"."id" AS "c0" FROM "users" WHERE ("users"."name" = $1 AND lower("email") = $2 AND "users"."isAdmin" = $3)`,
        params: ["Ada", "ada@example.com", true],
      });
    }),
  );

  it.effect("toFragment encodes parameters and names columns by selection key", () =>
    Effect.gen(function* () {
      const fake = { driver: "sqlite" } as SqlClient.SqlClient;
      const db = yield* Client.make(
        Client.connect(app, { primary: Effect.succeed(fake), dialect: Dialect.sqlite }),
      );
      const fragment = yield* db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.isAdmin, true))
        .toFragment();
      // A Postgres-style compiler, to check that the driver renumbers placeholders.
      const pg = Statement.makeCompiler({
        dialect: "pg",
        placeholder: (n) => "$" + n,
        onIdentifier: (id) => `"${id}"`,
        onRecordUpdate: () => ["", []],
        onCustom: () => ["", []],
      });
      const outer = Statement.fragment([
        Statement.literal("SELECT * FROM t WHERE a = "),
        Statement.parameter("before"),
        Statement.literal(" AND id IN ("),
        ...fragment.segments,
        Statement.literal(") AND b = "),
        Statement.parameter("after"),
      ]);
      expect(pg.compile(outer, true)).toEqual([
        `SELECT * FROM t WHERE a = $1 AND id IN (SELECT "users"."id" AS "id" FROM "users" WHERE "users"."isAdmin" = $2) AND b = $3`,
        // The boolean column encodes `true` as 1 on SQLite.
        ["before", 1, "after"],
      ]);
    }),
  );

  it("renders DDL from the declaration", () => {
    const table = Arr.getUnsafe(
      Snapshot.fromDatabase(app, Dialect.sqlite).objects.filter(
        (o): o is Snapshot.TableSnapshot => o.name === "posts",
      ),
      0,
    );
    expect(Ddl.createTable(table)).toMatchInlineSnapshot(`
      "CREATE TABLE "posts" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "author_id" INTEGER NOT NULL REFERENCES "users"("id"),
        "title" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'draft',
        "views" INTEGER NOT NULL DEFAULT 0,
        "meta" TEXT NOT NULL DEFAULT '{"tags":[]}',
        "reviewer_id" INTEGER REFERENCES "users"("id")
      )"
    `);
  });
});

describe("literals", () => {
  it("renders the infinities as overflowing reals and refuses NaN", () => {
    expect([Infinity, -Infinity].map(Dialect.sqlite.literal)).toEqual(["9e999", "-9e999"]);
    expect(() => Dialect.sqlite.literal(NaN)).toThrow(/NaN/);
  });
});
