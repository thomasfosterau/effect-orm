/**
 * npm run example
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import {
  Column,
  count,
  Database,
  Ddl,
  desc,
  eq,
  insert,
  select,
  sql,
  Table,
  update
} from "../src/index.ts"

// --- Schema ----------------------------------------------------------------

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().unique(),
  isAdmin: Column.boolean().default(false),
  createdAt: Column.timestamp().named("created_at").defaultFn(Column.now)
})

const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id").references(() => users.id),
  title: Column.text(),
  tags: Column.json(Schema.Array(Schema.String)).default([]),
  views: Column.integer().default(0)
})

export type User = Table.Select<typeof users>
export type NewUser = Table.Insert<typeof users>

// Effect Schemas for free, e.g. to validate an HTTP body before inserting.
const NewUserBody = Table.insertSchema(users)

// --- Program ---------------------------------------------------------------

const program = Effect.gen(function*() {
  yield* Ddl.create(users, posts)

  const body = yield* Schema.decodeUnknownEffect(NewUserBody)({ name: "Ada", email: "ada@example.com", isAdmin: 1 })
  const [ada] = yield* insert(users).values(body).returning()

  yield* insert(posts).values([
    { authorId: ada!.id, title: "Effect all the things", tags: ["effect"] },
    { authorId: ada!.id, title: "Drizzle, but Effect" }
  ])

  yield* update(posts)
    .set({ views: sql`${posts.views} + 10`.as(Schema.Int) })
    .where(eq(posts.title, "Drizzle, but Effect"))

  const feed = yield* select({ title: posts.title, author: users.name, views: posts.views, tags: posts.tags })
    .from(posts)
    .innerJoin(users, eq(posts.authorId, users.id))
    .orderBy(desc(posts.views))
  yield* Console.log(feed)

  const stats = yield* select({ author: users.name, posts: count(posts.id) })
    .from(users)
    .leftJoin(posts, eq(posts.authorId, users.id))
    .groupBy(users.id)
  yield* Console.log(stats)

  // Typed errors: a unique violation is a SqlError with a structured reason.
  yield* insert(users).values({ name: "Imposter", email: "ada@example.com" }).pipe(
    Effect.catchTag("SqlError", (e) => Console.log(`Rejected: ${e.reason._tag}`))
  )
})

const DatabaseLive = Database.layer().pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))

Effect.runPromise(program.pipe(Effect.provide(DatabaseLive)))
