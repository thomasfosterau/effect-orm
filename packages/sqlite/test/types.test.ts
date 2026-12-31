/**
 * Type-level tests, checked by `vp check`. The runtime body only exists so
 * the test runner picks the file up. Every `@ts-expect-error` is an
 * assertion that a mistake is rejected at compile time.
 */
import type * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  type Client,
  Constraint,
  Database,
  DatabaseError,
  View,
  count,
  type DecodeError,
  type EncodeError,
  eq,
  gt,
  Index,
  isNull,
  sql,
  sum,
  Table,
} from "@thomasfosterau/effect-orm";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import { Column } from "../src/index.ts";
import { type analytics, type app, events, PostMeta, posts, users } from "./schema.ts";

declare const db: Client.Client<typeof app>;
declare const metrics: Client.Client<typeof analytics>;
declare const both: Client.Client<typeof app | typeof analytics>;
const tenantA = Database.make("tenant_a", { users, posts });
const tenantB = Database.make("tenant_b", { users, posts });
declare const tenants: Client.Client<typeof tenantA | typeof tenantB>;
declare const withView: Client.Client<
  Database.Database<
    "v",
    {
      users: typeof users;
      authorsView: Table.AnyTable & { readonly [View.ViewTypeId]: View.ViewConfig };
    }
  >
>;

const titleIdx = Index.make("posts_title_idx", posts, [posts.title]);
declare const withIndex: Client.Client<
  Database.Database<"w", { users: typeof users; posts: typeof posts; titleIdx: typeof titleIdx }>
>;

describe("types", () => {
  it("compiles", () => {});
});

// Never called: these statements are only here to be type checked.
const store = (client: Client.AnyDatabaseClient, table: Table.AnyTable) => [
  client.select().from(table),
  client.insert(table),
  client.update(table).set({}).all(),
  client.deleteFrom(table).all(),
];

export const typeTests = () => {
  type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;
  type Failure<E> = E extends Effect.Effect<any, infer Err, any> ? Err : never;
  type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;

  // --- Table row types -------------------------------------------------------

  expectTypeOf<Table.Select<typeof users>>().toEqualTypeOf<{
    readonly id: number;
    readonly name: string;
    readonly email: string;
    readonly isAdmin: boolean;
    readonly bio: Option.Option<string>;
    readonly createdAt: DateTime.Utc;
  }>();

  expectTypeOf<Table.Insert<typeof users>>().toEqualTypeOf<{
    readonly name: string;
    readonly email: string;
    readonly id?: number;
    readonly isAdmin?: boolean;
    readonly bio?: string | Option.Option<string>;
    readonly createdAt?: DateTime.Utc;
  }>();

  expectTypeOf<Table.Select<typeof posts>["status"]>().toEqualTypeOf<"draft" | "published">();
  expectTypeOf<Table.Select<typeof posts>["meta"]>().toEqualTypeOf<PostMeta>();

  // Derived schemas line up with the row types.
  const UserSelect = Table.selectSchema(users);
  expectTypeOf<typeof UserSelect.Type>().toEqualTypeOf<Table.Select<typeof users>>();
  const UserInsert = Table.insertSchema(users);
  expectTypeOf<typeof UserInsert.Type>().toExtend<Table.Insert<typeof users>>();
  // The encoded side is what the driver sees: 0 | 1, or a bigint read under
  // SqlClient.SafeIntegers.
  expectTypeOf<NonNullable<(typeof UserInsert.Encoded)["isAdmin"]>>().toEqualTypeOf<
    0 | 1 | bigint
  >();

  // --- Column definitions ----------------------------------------------------

  // @ts-expect-error a foreign key must have the same type as the referenced column
  Column.text().references(() => users.id);

  // @ts-expect-error typed defaults
  Column.boolean().default("yes");

  // --- select ----------------------------------------------------------------

  const allUsers = db.select().from(users);
  expectTypeOf<Success<typeof allUsers>>().toEqualTypeOf<
    ReadonlyArray<Table.Select<typeof users>>
  >();
  expectTypeOf<Failure<typeof allUsers>>().toEqualTypeOf<SqlError | EncodeError | DecodeError>();
  // Bound to the client's connection: nothing left to provide.
  expectTypeOf<Requires<typeof allUsers>>().toEqualTypeOf<never>();

  const partial = db.select({ id: users.id, n: sql`1`.as(Schema.Finite) }).from(users);
  expectTypeOf<Success<typeof partial>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly n: number }>
  >();

  // where only accepts predicates over tables in the query
  // @ts-expect-error posts is not in this query
  db.select().from(users).where(eq(posts.id, 1));

  // comparisons are typed against the column
  // @ts-expect-error name is a string
  db.select().from(users).where(eq(users.name, 1));
  // @ts-expect-error status is "draft" | "published"
  db.select().from(posts).where(eq(posts.status, "archived"));
  // @ts-expect-error comparing columns of different types
  db.select().from(posts).innerJoin(users, eq(posts.title, users.id));

  // orderBy / groupBy are scoped too
  // @ts-expect-error posts is not in this query
  db.select().from(users).orderBy(posts.id);

  // Selecting a column from a table that is not joined: the query can be built,
  // but it requires a service that can never be provided.
  const missing = db.select({ title: posts.title }).from(users);
  expectTypeOf<Requires<typeof missing>>().toEqualTypeOf<TableNotInQuery<"posts">>();
  // The language service reports the same missing service as tsc.
  // @ts-expect-error not runnable
  // @effect-diagnostics-next-line missingEffectContext:off
  void (() => Effect.runPromise(missing));
  // ...joining the table fixes it.
  const fixed = missing.innerJoin(posts, eq(posts.authorId, users.id));
  expectTypeOf<Requires<typeof fixed>>().toEqualTypeOf<never>();

  // Joins
  const joined = db.select().from(posts).innerJoin(users, eq(posts.authorId, users.id));
  expectTypeOf<Success<typeof joined>[number]>().toEqualTypeOf<{
    readonly posts: Table.Select<typeof posts>;
    readonly users: Table.Select<typeof users>;
  }>();

  const left = db.select().from(users).leftJoin(posts, eq(posts.authorId, users.id));
  expectTypeOf<Success<typeof left>[number]>().toEqualTypeOf<{
    readonly users: Table.Select<typeof users>;
    readonly posts: Option.Option<Table.Select<typeof posts>>;
  }>();

  const leftFields = db
    .select({
      name: users.name,
      title: posts.title,
      posts: count(posts.id),
      views: sum(posts.views),
    })
    .from(users)
    .leftJoin(posts, eq(posts.authorId, users.id))
    .groupBy(users.id);
  expectTypeOf<Success<typeof leftFields>[number]>().toEqualTypeOf<{
    readonly name: string;
    readonly title: Option.Option<string>; // outer join makes it nullable
    readonly posts: number; // count is never null
    readonly views: Option.Option<number>; // sum over nothing is null
  }>();

  // @ts-expect-error joining the same table twice needs an alias
  db.select().from(users).innerJoin(users, eq(users.id, users.id));

  const reviewer = Table.alias(users, "reviewer");
  const selfJoin = db
    .select({ author: users.name, reviewer: reviewer.name })
    .from(posts)
    .innerJoin(users, eq(posts.authorId, users.id))
    .leftJoin(reviewer, eq(posts.reviewerId, reviewer.id));
  expectTypeOf<Success<typeof selfJoin>[number]>().toEqualTypeOf<{
    readonly author: string;
    readonly reviewer: Option.Option<string>;
  }>();
  // @ts-expect-error the alias is a different table as far as scoping goes
  db.select().from(users).where(eq(reviewer.id, 1));

  // first / one
  expectTypeOf<Success<ReturnType<typeof allUsers.first>>>().toEqualTypeOf<
    Option.Option<Table.Select<typeof users>>
  >();
  expectTypeOf<Failure<ReturnType<typeof allUsers.one>>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();

  // --- insert ----------------------------------------------------------------

  const ins = db.insert(users).values({ name: "Ada", email: "a@b.c" });
  // No returning: nothing to decode, so no DecodeError.
  expectTypeOf<Success<typeof ins>>().toEqualTypeOf<void>();
  // Writes can violate constraints; selects cannot.
  expectTypeOf<Failure<typeof ins>>().toEqualTypeOf<
    SqlError | EncodeError | DatabaseError.ConstraintViolation
  >();

  const insRet = ins.returning({ id: users.id });
  expectTypeOf<Success<typeof insRet>>().toEqualTypeOf<ReadonlyArray<{ readonly id: number }>>();
  expectTypeOf<Failure<typeof insRet>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | DatabaseError.ConstraintViolation
  >();
  expectTypeOf<Failure<ReturnType<typeof db.batch<[typeof allUsers]>>>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError
  >();
  class Taken extends Schema.TaggedError<Taken>()("Taken", {}) {}
  const mapped = ins.pipe(DatabaseError.mapConstraint({ users_email_key: () => new Taken() }));
  expectTypeOf<Failure<typeof mapped>>().toEqualTypeOf<
    SqlError | EncodeError | DatabaseError.ConstraintViolation | Taken
  >();
  const readWrite = db.batch([allUsers, ins]);
  expectTypeOf<Failure<typeof readWrite>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | DatabaseError.ConstraintViolation
  >();

  // @ts-expect-error email is required
  db.insert(users).values({ name: "Ada" });
  // @ts-expect-error wrong type
  db.insert(users).values({ name: "Ada", email: "a@b.c", isAdmin: "yes" });
  // @ts-expect-error unknown column
  db.insert(users).values({ name: "Ada", email: "a@b.c", nope: 1 });
  // @ts-expect-error json columns are typed by their schema
  db.insert(posts).values({ authorId: 1, title: "t", meta: { tags: [1] } });
  // @ts-expect-error returning only from the inserted table
  ins.returning({ title: posts.title });

  // --- update / delete -------------------------------------------------------

  // @ts-expect-error an update is not runnable until you choose rows
  void (() => Effect.runPromise(db.update(users).set({ name: "x" })));
  // @ts-expect-error same for delete
  void (() => Effect.runPromise(db.deleteFrom(users)));

  const upd = db
    .update(posts)
    .set({ views: sql`${posts.views} + 1`.as(Schema.Int) })
    .where(gt(posts.views, 0));
  expectTypeOf<Success<typeof upd>>().toEqualTypeOf<void>();
  // @ts-expect-error wrong type in set
  db.update(posts).set({ views: "many" });
  // @ts-expect-error set expressions must be over the same table
  db.update(posts).set({ title: users.name });
  // @ts-expect-error where must be over the updated table
  db.update(posts).set({ views: 1 }).where(eq(users.id, 1));

  const del = db.deleteFrom(posts).where(isNull(posts.reviewerId)).returning();
  expectTypeOf<Success<typeof del>>().toEqualTypeOf<ReadonlyArray<Table.Select<typeof posts>>>();

  // --- declared databases ----------------------------------------------------

  // A client only accepts its own database's tables...
  // @ts-expect-error events belongs to the analytics database
  db.insert(events);
  // @ts-expect-error ...in every builder
  db.select().from(events);
  // @ts-expect-error ...including joins
  db.select().from(users).innerJoin(events, eq(events.id, users.id));
  // @ts-expect-error
  db.update(events);
  // @ts-expect-error
  db.deleteFrom(events);
  // @ts-expect-error and the other way round
  metrics.select().from(users);

  // Aliases of a declared table are fine.
  db.select().from(Table.alias(users, "u"));
  const counted = metrics.select({ n: count() }).from(events);
  expectTypeOf<Success<typeof counted>>().toEqualTypeOf<ReadonlyArray<{ readonly n: number }>>();

  // --- one client, several databases -----------------------------------------

  // Builders route by table, and their types follow.
  const appUsers = both.select({ name: users.name }).from(users);
  expectTypeOf<Success<typeof appUsers>>().toEqualTypeOf<
    ReadonlyArray<{ readonly name: string }>
  >();
  both.insert(events).values({ name: "signup" });
  // @ts-expect-error a query stays within the database of its FROM table
  both.select().from(users).innerJoin(events, eq(events.id, users.id));
  // @ts-expect-error a table no database declares
  both.select().from(Table.make("nope", { id: Column.integer() }));
  // Per-database clients, and database-level operations live under `databases`.
  both.databases.analytics.transaction(Effect.void);
  // @ts-expect-error a multi-database client has no single transaction
  both.transaction(Effect.void);

  // A table declared in two databases (say, per-tenant copies) must be addressed explicitly.
  // @ts-expect-error ambiguous
  tenants.select().from(users);
  tenants.databases.tenant_a.select().from(users);

  // --- views -----------------------------------------------------------------

  const authorsView = View.make("authors_view", (queryBuilders) =>
    queryBuilders
      .select({ id: users.id, posts: count(posts.id), latest: posts.title })
      .from(users)
      .leftJoin(posts, eq(posts.authorId, users.id))
      .groupBy(users.id),
  );
  expectTypeOf<Table.Select<typeof authorsView>>().toEqualTypeOf<{
    readonly id: number;
    readonly posts: number;
    readonly latest: Option.Option<string>; // from the left join
  }>();
  const inlined = View.inline(authorsView, "a");
  expectTypeOf<Table.Select<typeof inlined>>().toEqualTypeOf<Table.Select<typeof authorsView>>();
  withView.select().from(inlined).where(gt(inlined.posts, 1));
  // @ts-expect-error only views can be inlined
  View.inline(users, "u");
  // Columns of a view are expressions like any other.
  void gt(authorsView.posts, 1);
  // @ts-expect-error a view's selection must come from tables in its query
  View.make("bad", (queryBuilders) => queryBuilders.select({ title: posts.title }).from(users));
  // @ts-expect-error views cannot be written to
  withView.insert(authorsView);
  withView.select().from(authorsView).where(gt(authorsView.posts, 1));

  // --- Table-level constraints -----------------------------------------------

  const parent = Table.make("parent", { id: Column.integer(), tag: Column.text() });
  Table.make("child", { pid: Column.integer(), ptag: Column.text() }, (table) => [
    Constraint.primaryKey({ columns: [table.pid, table.ptag] }),
    Constraint.foreignKey({
      columns: [table.pid, table.ptag],
      foreignColumns: [parent.id, parent.tag],
    }),
    Constraint.foreignKey({
      columns: [table.pid, table.ptag],
      // @ts-expect-error the foreign columns' types must line up with the columns'
      foreignColumns: [parent.tag, parent.id],
    }),
  ]);
  // @ts-expect-error a key over another table's column
  Table.make("c2", { a: Column.integer() }, () => [Constraint.unique().on(parent.id)]);
  // @ts-expect-error a check over another table
  Table.make("c3", { a: Column.integer() }, () => [Constraint.check("c", gt(parent.id, 0))]);
  Column.integer().references(() => users.id, { onDelete: "cascade", onUpdate: "set null" });
  // @ts-expect-error not a referential action
  Column.integer().references(() => users.id, { onDelete: "explode" });

  // --- A library's client over an application's tables -----------------------

  // Every application's client is one, whatever else its database declares.
  const lib: Client.AnyDatabaseClient = withIndex;
  const libOfMany: Client.AnyDatabaseClient = both.app;
  // And it takes any table, known or not.
  void [lib, libOfMany, store];
  // @ts-expect-error an AnyDatabaseClient isn't an application's own client
  const _narrowed: Client.DatabaseClient<typeof app> = lib;
};
