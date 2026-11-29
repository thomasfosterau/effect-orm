import { SqliteClient } from "@effect/sql-sqlite-node"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
  and,
  count,
  Database,
  Ddl,
  Dialect,
  deleteFrom,
  desc,
  eq,
  excluded,
  gt,
  inArray,
  insert,
  isNull,
  like,
  select,
  sql,
  Table,
  update
} from "../src/index.ts"
import { posts, users } from "./schema.ts"

const TestDb = Database.layer().pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))

const run = <A, E>(effect: Effect.Effect<A, E, Database.Database>) =>
  Effect.runPromise(
    Effect.gen(function*() {
      yield* Ddl.create(users, posts)
      return yield* effect
    }).pipe(Effect.provide(TestDb))
  )

const runExit = <A, E>(effect: Effect.Effect<A, E, Database.Database>) =>
  Effect.runPromiseExit(
    Effect.gen(function*() {
      yield* Ddl.create(users, posts)
      return yield* effect
    }).pipe(Effect.provide(TestDb))
  )

const seed = Effect.gen(function*() {
  const [ada, bob] = yield* insert(users).values([
    { name: "Ada", email: "ada@example.com", isAdmin: true },
    { name: "Bob", email: "bob@example.com", bio: "hi" }
  ]).returning()
  yield* insert(posts).values([
    { authorId: ada!.id, title: "Effect", status: "published", meta: { tags: ["fp", "ts"] } },
    { authorId: ada!.id, title: "Drizzle", reviewerId: bob!.id },
    { authorId: bob!.id, title: "Hello", views: 10 }
  ])
  return { ada: ada!, bob: bob! }
})

describe("insert", () => {
  it("returns decoded rows, applying defaults", () =>
    run(Effect.gen(function*() {
      const [row] = yield* insert(users).values({ name: "Ada", email: "ada@example.com" }).returning()
      expect(row).toMatchObject({ id: 1, name: "Ada", isAdmin: false, bio: null })
      expect(DateTime.isDateTime(row!.createdAt)).toBe(true)
    })))

  it("encodes values through column schemas", () =>
    run(Effect.gen(function*() {
      yield* seed
      const stored = yield* Effect.gen(function*() {
        const db = yield* Database.Database
        return yield* db.client.unsafe<{ isAdmin: number; meta: string }>(
          `SELECT "isAdmin", "meta" FROM "users", "posts" WHERE "users"."id" = 1 AND "posts"."id" = 1`
        )
      })
      expect(stored[0]).toEqual({ isAdmin: 1, meta: "{\"tags\":[\"fp\",\"ts\"]}" })
    })))

  it("supports upserts with excluded()", () =>
    run(Effect.gen(function*() {
      yield* seed
      const [row] = yield* insert(users)
        .values({ name: "Ada Lovelace", email: "ada@example.com" })
        .onConflictDoUpdate({ target: users.email, set: { name: excluded(users.name) } })
        .returning({ id: users.id, name: users.name })
      expect(row).toEqual({ id: 1, name: "Ada Lovelace" })
      yield* insert(users).values({ name: "Dup", email: "bob@example.com" }).onConflictDoNothing()
      expect(yield* select({ n: count() }).from(users).one()).toEqual({ n: 2 })
    })))

  it("fails with a typed SqlError on constraint violations", async () => {
    const exit = await runExit(Effect.gen(function*() {
      yield* seed
      yield* insert(users).values({ name: "Ada 2", email: "ada@example.com" })
    }))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(exit.cause)).toMatch(/SqlError|UniqueViolation|UNIQUE/)
  })

  it("fails with an EncodeError when a value violates the column schema", async () => {
    const exit = await runExit(
      insert(posts).values({ authorId: 1.5, title: "bad" }).pipe(
        Effect.catchTag("EncodeError", (e) => Effect.succeed(`encode: ${e.cause.message}`))
      )
    )
    expect(Exit.isSuccess(exit) && String(exit.value)).toMatch(/^encode:/)
  })
})

describe("select", () => {
  it("selects whole rows", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select().from(posts).orderBy(posts.id)
      expect(rows.map((p) => [p.title, p.status, p.meta.tags])).toEqual([
        ["Effect", "published", ["fp", "ts"]],
        ["Drizzle", "draft", []],
        ["Hello", "draft", []]
      ])
    })))

  it("selects partial fields with where / orderBy / limit", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select({ id: posts.id, title: posts.title })
        .from(posts)
        .where(and(gt(posts.views, -1), like(posts.title, "%e%")))
        .orderBy(desc(posts.title))
        .limit(2)
      expect(rows).toEqual([{ id: 3, title: "Hello" }, { id: 1, title: "Effect" }])
    })))

  it("decodes booleans, json and nullable columns", () =>
    run(Effect.gen(function*() {
      yield* seed
      const ada = yield* select().from(users).where(eq(users.isAdmin, true)).one()
      expect(ada.name).toBe("Ada")
      expect(ada.bio).toBeNull()
      const none = yield* select().from(users).where(eq(users.name, "Nobody")).first()
      expect(Option.isNone(none)).toBe(true)
    })))

  it("one() fails with NotFoundError", async () => {
    const exit = await runExit(select().from(users).where(eq(users.id, 42)).one())
    expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/NotFoundError/)
  })

  it("inner join nests whole tables by name", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select().from(posts).innerJoin(users, eq(posts.authorId, users.id)).orderBy(posts.id)
      expect(rows[0]!.users.name).toBe("Ada")
      expect(rows[0]!.posts.title).toBe("Effect")
    })))

  it("left join yields null for missing rows", () =>
    run(Effect.gen(function*() {
      yield* seed
      const reviewer = Table.alias(users, "reviewer")
      const rows = yield* select({ title: posts.title, reviewer: reviewer.name, author: users })
        .from(posts)
        .innerJoin(users, eq(posts.authorId, users.id))
        .leftJoin(reviewer, eq(posts.reviewerId, reviewer.id))
        .orderBy(posts.id)
      expect(rows.map((r) => [r.title, r.author.name, r.reviewer])).toEqual([
        ["Effect", "Ada", null],
        ["Drizzle", "Ada", "Bob"],
        ["Hello", "Bob", null]
      ])
    })))

  it("nested left-joined table is null when unmatched", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select({ name: users.name, post: posts })
        .from(users)
        .leftJoin(posts, and(eq(posts.authorId, users.id), eq(posts.views, 999)))
      expect(rows.every((r) => r.post === null)).toBe(true)
    })))

  it("aggregates with groupBy / having", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select({ author: users.name, posts: count(posts.id) })
        .from(users)
        .leftJoin(posts, eq(posts.authorId, users.id))
        .groupBy(users.id)
        .having(gt(count(posts.id), 1))
      expect(rows).toEqual([{ author: "Ada", posts: 2 }])
    })))

  it("raw sql with a schema", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* select({ len: sql`length(${users.name})`.as(Schema.Number) })
        .from(users)
        .where(inArray(users.name, ["Ada"]))
      expect(rows).toEqual([{ len: 3 }])
    })))

  it("surfaces bad data as a DecodeError", async () => {
    const exit = await runExit(Effect.gen(function*() {
      yield* seed
      const db = yield* Database.Database
      yield* db.client.unsafe(`UPDATE "posts" SET "status" = 'archived' WHERE "id" = 1`)
      return yield* select({ status: posts.status }).from(posts).pipe(
        Effect.catchTag("DecodeError", () => Effect.succeed("decode-error" as const))
      )
    }))
    expect(Exit.isSuccess(exit) && exit.value).toBe("decode-error")
  })
})

describe("update / delete", () => {
  it("updates with values and expressions", () =>
    run(Effect.gen(function*() {
      yield* seed
      const rows = yield* update(posts)
        .set({ views: sql`${posts.views} + 1`.as(Schema.Int), status: "published" })
        .where(eq(posts.title, "Hello"))
        .returning({ views: posts.views, status: posts.status })
      expect(rows).toEqual([{ views: 11, status: "published" }])
    })))

  it("deletes with returning", () =>
    run(Effect.gen(function*() {
      yield* seed
      const gone = yield* deleteFrom(posts).where(isNull(posts.reviewerId)).returning({ id: posts.id })
      expect(gone.map((r) => r.id).sort()).toEqual([1, 3])
      yield* deleteFrom(posts).all()
      expect(yield* select({ n: count() }).from(posts).one()).toEqual({ n: 0 })
    })))

  it("runs in a transaction and rolls back on failure", () =>
    run(Effect.gen(function*() {
      yield* seed
      const result = yield* Database.transaction(Effect.gen(function*() {
        yield* update(users).set({ name: "Changed" }).all()
        return yield* Effect.fail("boom" as const)
      })).pipe(Effect.flip)
      expect(result).toBe("boom")
      const names = yield* select({ name: users.name }).from(users).orderBy(users.id)
      expect(names).toEqual([{ name: "Ada" }, { name: "Bob" }])
    })))
})

describe("toSQL", () => {
  it("renders sqlite and postgres", () => {
    const q = select({ id: users.id }).from(users).where(and(eq(users.name, "Ada"), eq(users.isAdmin, true))).limit(5)
    expect(q.toSQL()).toEqual({
      sql:
        `SELECT "users"."id" AS "c0" FROM "users" WHERE ("users"."name" = ? AND "users"."isAdmin" = ?) LIMIT ?`,
      params: ["Ada", true, 5]
    })
    expect(q.toSQL(Dialect.postgres).sql).toContain(`"users"."name" = $1 AND "users"."isAdmin" = $2) LIMIT $3`)
  })

  it("renders DDL", () => {
    expect(Ddl.createTable(posts)).toMatchInlineSnapshot(`
      "CREATE TABLE "posts" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "author_id" INTEGER NOT NULL REFERENCES "users"("id"),
        "title" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'draft',
        "views" INTEGER NOT NULL DEFAULT 0,
        "meta" TEXT NOT NULL DEFAULT '{"tags":[]}',
        "reviewer_id" INTEGER REFERENCES "users"("id")
      )"
    `)
  })
})
