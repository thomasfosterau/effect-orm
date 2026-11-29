/**
 * Type-level tests. These are checked by `tsc` (npm run check); the runtime
 * body only exists so vitest picks the file up. Every `@ts-expect-error` is an
 * assertion that a mistake is rejected at compile time.
 */
import type * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SqlError } from "effect/sql/SqlError"
import { describe, expectTypeOf, it } from "vitest"
import {
  Column,
  count,
  type Database,
  deleteFrom,
  eq,
  gt,
  insert,
  isNull,
  select,
  sql,
  sum,
  Table,
  update
} from "../src/index.ts"
import type { TableNotInQuery } from "../src/Query.ts"
import { PostMeta, posts, users } from "./schema.ts"

type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never
type Failure<E> = E extends Effect.Effect<any, infer Err, any> ? Err : never
type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never

describe("types", () => {
  it("compiles", () => {})
})

// --- Table row types -------------------------------------------------------

expectTypeOf<Table.Select<typeof users>>().toEqualTypeOf<{
  readonly id: number
  readonly name: string
  readonly email: string
  readonly isAdmin: boolean
  readonly bio: string | null
  readonly createdAt: DateTime.Utc
}>()

expectTypeOf<Table.Insert<typeof users>>().toEqualTypeOf<{
  readonly name: string
  readonly email: string
  readonly id?: number
  readonly isAdmin?: boolean
  readonly bio?: string | null
  readonly createdAt?: DateTime.Utc
}>()

expectTypeOf<Table.Select<typeof posts>["status"]>().toEqualTypeOf<"draft" | "published">()
expectTypeOf<Table.Select<typeof posts>["meta"]>().toEqualTypeOf<typeof PostMeta.Type>()

// Derived schemas line up with the row types.
const UserSelect = Table.selectSchema(users)
expectTypeOf<typeof UserSelect.Type>().toEqualTypeOf<Table.Select<typeof users>>()
const UserInsert = Table.insertSchema(users)
expectTypeOf<typeof UserInsert.Type>().toEqualTypeOf<Table.Insert<typeof users>>()
// The encoded side is what the driver sees.
expectTypeOf<(typeof UserInsert.Encoded)["isAdmin"]>().toEqualTypeOf<0 | 1 | undefined>()

// --- Column definitions ----------------------------------------------------

// @ts-expect-error a foreign key must have the same type as the referenced column
Column.text().references(() => users.id)

// @ts-expect-error typed defaults
Column.boolean().default("yes")

// --- select ----------------------------------------------------------------

const allUsers = select().from(users)
expectTypeOf<Success<typeof allUsers>>().toEqualTypeOf<ReadonlyArray<Table.Select<typeof users>>>()
expectTypeOf<Failure<typeof allUsers>>().toEqualTypeOf<SqlError | Database.EncodeError | Database.DecodeError>()
expectTypeOf<Requires<typeof allUsers>>().toEqualTypeOf<Database.Database>()

const partial = select({ id: users.id, n: sql`1`.as(Schema.Number) }).from(users)
expectTypeOf<Success<typeof partial>>().toEqualTypeOf<ReadonlyArray<{ readonly id: number; readonly n: number }>>()

// where only accepts predicates over tables in the query
// @ts-expect-error posts is not in this query
select().from(users).where(eq(posts.id, 1))

// comparisons are typed against the column
// @ts-expect-error name is a string
select().from(users).where(eq(users.name, 1))
// @ts-expect-error status is "draft" | "published"
select().from(posts).where(eq(posts.status, "archived"))
// @ts-expect-error comparing columns of different types
select().from(posts).innerJoin(users, eq(posts.title, users.id))

// orderBy / groupBy are scoped too
// @ts-expect-error posts is not in this query
select().from(users).orderBy(posts.id)

// Selecting a column from a table that is not joined: the query can be built,
// but it requires a service that can never be provided.
const missing = select({ title: posts.title }).from(users)
expectTypeOf<Requires<typeof missing>>().toEqualTypeOf<Database.Database | TableNotInQuery<"posts">>()
// @ts-expect-error not runnable
void (() => Effect.runPromise(Effect.provide(missing, null as any as import("effect/Layer").Layer<Database.Database>)))
// ...joining the table fixes it.
const fixed = missing.innerJoin(posts, eq(posts.authorId, users.id))
expectTypeOf<Requires<typeof fixed>>().toEqualTypeOf<Database.Database>()

// Joins
const joined = select().from(posts).innerJoin(users, eq(posts.authorId, users.id))
expectTypeOf<Success<typeof joined>[number]>().toEqualTypeOf<{
  readonly posts: Table.Select<typeof posts>
  readonly users: Table.Select<typeof users>
}>()

const left = select().from(users).leftJoin(posts, eq(posts.authorId, users.id))
expectTypeOf<Success<typeof left>[number]>().toEqualTypeOf<{
  readonly users: Table.Select<typeof users>
  readonly posts: Table.Select<typeof posts> | null
}>()

const leftFields = select({ name: users.name, title: posts.title, posts: count(posts.id), views: sum(posts.views) })
  .from(users)
  .leftJoin(posts, eq(posts.authorId, users.id))
  .groupBy(users.id)
expectTypeOf<Success<typeof leftFields>[number]>().toEqualTypeOf<{
  readonly name: string
  readonly title: string | null // outer join makes it nullable
  readonly posts: number // count is never null
  readonly views: number | null // sum over nothing is null
}>()

// @ts-expect-error joining the same table twice needs an alias
select().from(users).innerJoin(users, eq(users.id, users.id))

const reviewer = Table.alias(users, "reviewer")
const selfJoin = select({ author: users.name, reviewer: reviewer.name })
  .from(posts)
  .innerJoin(users, eq(posts.authorId, users.id))
  .leftJoin(reviewer, eq(posts.reviewerId, reviewer.id))
expectTypeOf<Success<typeof selfJoin>[number]>().toEqualTypeOf<{
  readonly author: string
  readonly reviewer: string | null
}>()
// @ts-expect-error the alias is a different table as far as scoping goes
select().from(users).where(eq(reviewer.id, 1))

// first / one
expectTypeOf<Success<ReturnType<typeof allUsers.first>>>().toEqualTypeOf<Option.Option<Table.Select<typeof users>>>()
expectTypeOf<Failure<ReturnType<typeof allUsers.one>>>().toEqualTypeOf<
  SqlError | Database.EncodeError | Database.DecodeError | Database.NotFoundError
>()

// --- insert ----------------------------------------------------------------

const ins = insert(users).values({ name: "Ada", email: "a@b.c" })
// No returning: nothing to decode, so no DecodeError.
expectTypeOf<Success<typeof ins>>().toEqualTypeOf<void>()
expectTypeOf<Failure<typeof ins>>().toEqualTypeOf<SqlError | Database.EncodeError>()

const insRet = ins.returning({ id: users.id })
expectTypeOf<Success<typeof insRet>>().toEqualTypeOf<ReadonlyArray<{ readonly id: number }>>()

// @ts-expect-error email is required
insert(users).values({ name: "Ada" })
// @ts-expect-error wrong type
insert(users).values({ name: "Ada", email: "a@b.c", isAdmin: "yes" })
// @ts-expect-error unknown column
insert(users).values({ name: "Ada", email: "a@b.c", nope: 1 })
// @ts-expect-error json columns are typed by their schema
insert(posts).values({ authorId: 1, title: "t", meta: { tags: [1] } })
// @ts-expect-error returning only from the inserted table
ins.returning({ title: posts.title })

// --- update / delete -------------------------------------------------------

// @ts-expect-error an update is not runnable until you choose rows
void (() => Effect.runPromise(update(users).set({ name: "x" })))
// @ts-expect-error same for delete
void (() => Effect.runPromise(deleteFrom(users)))

const upd = update(posts).set({ views: sql`${posts.views} + 1`.as(Schema.Int) }).where(gt(posts.views, 0))
expectTypeOf<Success<typeof upd>>().toEqualTypeOf<void>()
// @ts-expect-error wrong type in set
update(posts).set({ views: "many" })
// @ts-expect-error set expressions must be over the same table
update(posts).set({ title: users.name })
// @ts-expect-error where must be over the updated table
update(posts).set({ views: 1 }).where(eq(users.id, 1))

const del = deleteFrom(posts).where(isNull(posts.reviewerId)).returning()
expectTypeOf<Success<typeof del>>().toEqualTypeOf<ReadonlyArray<Table.Select<typeof posts>>>()
