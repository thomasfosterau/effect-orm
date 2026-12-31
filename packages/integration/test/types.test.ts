/**
 * Type-level tests, checked by `vp check` (the runtime body is empty).
 * These complement `packages/sqlite/test/types.test.ts`: Postgres column
 * types, operators, aggregates, upserts, derived schemas and error
 * channels, over both dialects' columns.
 *
 * `@ts-expect-error` lines assert that a mistake is rejected. A line marked
 * `known bug Bn` would assert an open bug (see bugs.ts): once it is fixed the
 * directive becomes unused, `vp check` fails, and the marker goes.
 */
import type * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  and,
  avg,
  between,
  Client,
  Constraint,
  count,
  countDistinct,
  Database,
  type DecodeError,
  type EncodeError,
  eq,
  excluded,
  exists,
  gt,
  ilike,
  inArray,
  isNull,
  like,
  max,
  min,
  not,
  notBetween,
  notExists,
  notIlike,
  notInArray,
  notLike,
  or,
  scalar,
  sql,
  sum,
  Repository,
  Table,
  unionAll,
  View,
  DatabaseError,
} from "@thomasfosterau/effect-orm";
import type { Expr, Predicate } from "@thomasfosterau/effect-orm/Expr";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import type { Columns } from "./harness.ts";
import { makeSchema } from "./schema.ts";

describe("types", () => {
  it("compiles", () => {});
});

type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;
type Failure<E> = E extends Effect.Effect<any, infer Err, any> ? Err : never;
type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;

// Both dialects' column modules satisfy the shared `Columns` interface, so
// the shared schema means the same thing everywhere.
export const sqliteColumns: Columns = {
  ...Sqlite.Column,
  nowSql: Sqlite.Column.nowMillis,
};
export const pgColumns: Columns = {
  ...Pg.Column,
  real: Pg.Column.doublePrecision,
  json: Pg.Column.jsonb,
  nowSql: Pg.Column.nowSql,
};

const firstSchema = makeSchema(sqliteColumns);
const secondSchema = makeSchema(pgColumns);

/** A client over any declared database, for types only. */
declare const clientOf: <D extends Database.AnyDatabase>(database: D) => Client.Client<D>;

// Never called: only type checked.
export const typeTests = (db: Client.Client<typeof firstSchema.app>) => {
  // --- the shared schema has the same row types on both dialects -------------

  expectTypeOf<Table.Select<typeof firstSchema.users>>().toEqualTypeOf<
    Table.Select<typeof secondSchema.users>
  >();
  expectTypeOf<Table.Insert<typeof firstSchema.posts>>().toEqualTypeOf<
    Table.Insert<typeof secondSchema.posts>
  >();
  expectTypeOf<Table.Select<typeof firstSchema.samples>>().toEqualTypeOf<{
    readonly id: number;
    readonly int: Option.Option<number>;
    readonly real: Option.Option<number>;
    readonly text: Option.Option<string>;
    readonly bool: Option.Option<boolean>;
    readonly ts: Option.Option<DateTime.Utc>;
    readonly choice: Option.Option<"a" | "b" | "c">;
  }>();

  // Everything with a default, autoIncrement, defaultFn or NULL is optional on insert.
  expectTypeOf<Table.Insert<typeof firstSchema.defaults>>().toEqualTypeOf<{
    readonly id?: number;
    readonly int?: number;
    readonly text?: string;
    readonly bool?: boolean;
    readonly real?: number;
    readonly sqlTs?: DateTime.Utc;
    readonly fnText?: string;
    readonly maybe?: string | Option.Option<string>;
  }>();

  // --- Postgres column types ---------------------------------------------------

  const mood = Pg.Type.enum("mood", ["happy", "sad"]);
  const email = Pg.Type.domain("email", "text", Schema.String);
  const pgTable = Table.make("pg_types", {
    id: Pg.Column.uuid().primaryKey().defaultSql(Pg.Column.randomUuidSql),
    big: Pg.Column.bigint(),
    code: Pg.Column.varchar(3),
    mood: Pg.Column.enumOf(mood),
    email: Pg.Column.domainOf(email),
    at: Pg.Column.timestamp(),
    doc: Pg.Column.jsonb(Schema.Struct({ a: Schema.Finite })).nullable(),
    flag: Pg.Column.boolean(),
  });
  expectTypeOf<Table.Select<typeof pgTable>>().toEqualTypeOf<{
    readonly id: string;
    readonly big: bigint;
    readonly code: string;
    readonly mood: "happy" | "sad";
    readonly email: string;
    readonly at: DateTime.Utc;
    readonly doc: Option.Option<{ readonly a: number }>;
    readonly flag: boolean;
  }>();
  // @ts-expect-error not an enum value
  Table.make("x", { m: Pg.Column.enumOf(mood).default("angry") });

  // --- operators -----------------------------------------------------------------

  // Comparisons are NULL when an operand can be (three-valued logic).
  expectTypeOf(eq(firstSchema.users.age, 3)).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  expectTypeOf(eq(firstSchema.users.id, 3)).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(eq(firstSchema.posts.reviewerId, firstSchema.users.id)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "posts" | "users">
  >();
  expectTypeOf(isNull(firstSchema.users.age)).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(and(eq(firstSchema.users.id, 1), eq(firstSchema.posts.id, 2))).toEqualTypeOf<
    Expr<boolean, "users" | "posts">
  >();
  expectTypeOf(or(eq(firstSchema.users.id, 1), gt(firstSchema.users.age, 2))).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  expectTypeOf(not(like(firstSchema.users.bio, "%"))).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  expectTypeOf(or()).toEqualTypeOf<Expr<boolean, never>>();
  // Every comparison is a Predicate, so where() takes it.
  expectTypeOf(eq(firstSchema.users.age, 3)).toExtend<Predicate<"users">>();
  inArray(firstSchema.users.id, [1, 2]);
  // @ts-expect-error inArray elements are typed by the column
  inArray(firstSchema.users.id, ["1"]);
  // @ts-expect-error inArray never takes null
  inArray(firstSchema.users.age, [null]);
  between(firstSchema.posts.views, 1, 10);
  // @ts-expect-error between bounds are typed by the column
  between(firstSchema.posts.views, "a", "z");
  like(firstSchema.users.bio, "%x%");
  // @ts-expect-error like is for strings
  like(firstSchema.users.age, "%1%");
  isNull(firstSchema.users.bio);
  // @ts-expect-error comparing with null is isNull's job
  eq(firstSchema.users.bio, null);
  // @ts-expect-error literal columns compare with their literals only
  eq(firstSchema.posts.status, "deleted");
  eq(firstSchema.posts.status, "archived");

  // --- aggregates ----------------------------------------------------------------

  const agg = db
    .select({
      n: count(),
      c: count(firstSchema.users.bio),
      d: countDistinct(firstSchema.users.age),
      sum: sum(firstSchema.users.age),
      avg: avg(firstSchema.users.age),
      min: min(firstSchema.users.name),
      max: max(firstSchema.users.createdAt),
    })
    .from(firstSchema.users);
  expectTypeOf<Success<typeof agg>>().toEqualTypeOf<
    ReadonlyArray<{
      readonly n: number;
      readonly c: number;
      readonly d: number;
      readonly sum: Option.Option<number>;
      readonly avg: Option.Option<number>;
      readonly min: Option.Option<string>;
      readonly max: Option.Option<DateTime.Utc>;
    }>
  >();
  // @ts-expect-error sum is for numbers
  sum(firstSchema.users.name);
  // @ts-expect-error avg is for numbers
  avg(firstSchema.users.createdAt);

  // having / groupBy are scoped to the query's tables.
  db.select({ n: count() })
    .from(firstSchema.posts)
    .groupBy(firstSchema.posts.authorId)
    .having(gt(count(), 1));
  // @ts-expect-error users is not in this query
  db.select({ n: count() }).from(firstSchema.posts).having(gt(firstSchema.users.id, 1));

  // --- selectDistinct, first, one -----------------------------------------------

  const distinct = db.selectDistinct({ status: firstSchema.posts.status }).from(firstSchema.posts);
  expectTypeOf<Success<typeof distinct>>().toEqualTypeOf<
    ReadonlyArray<{ readonly status: "draft" | "published" | "archived" }>
  >();
  expectTypeOf<Success<ReturnType<typeof distinct.first>>>().toEqualTypeOf<
    Option.Option<{ readonly status: "draft" | "published" | "archived" }>
  >();
  expectTypeOf<Failure<ReturnType<typeof distinct.one>>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();

  // --- raw sql -------------------------------------------------------------------

  const raw = sql`length(${firstSchema.users.name})`;
  expectTypeOf(raw.as(Schema.Finite)).toEqualTypeOf<
    import("@thomasfosterau/effect-orm/Expr").Expr<number, "users">
  >();
  // A raw fragment over posts still cannot sneak into a users query.
  const foreign = sql`${firstSchema.posts.id} = 1`.as(Schema.Boolean);
  // @ts-expect-error posts is not in this query
  db.select().from(firstSchema.users).where(foreign);

  // --- optional conditions -------------------------------------------------------

  const maybe = [eq(firstSchema.users.id, 1)][1];
  db.select()
    .from(firstSchema.users)
    .where(and(maybe, or(maybe, undefined)))
    .where(maybe);
  db.select()
    .from(firstSchema.users)
    // @ts-expect-error posts is not in this query, whatever else is optional
    .where(and(maybe, eq(firstSchema.posts.id, 1)));
  // @ts-expect-error a delete needs a condition, or .all()
  db.deleteFrom(firstSchema.users).where(maybe);
  // @ts-expect-error an update needs a condition, or .all()
  db.update(firstSchema.users).set({ name: "a" }).where(maybe);

  // --- upserts -------------------------------------------------------------------

  db.insert(firstSchema.users)
    .values({ name: "a", email: "b" })
    .onConflictDoUpdate({
      target: firstSchema.users.email,
      set: { name: excluded(firstSchema.users.name) },
    });
  db.insert(firstSchema.users)
    .values({ name: "a", email: "b" })
    // @ts-expect-error the conflict target must be a column of the inserted table
    .onConflictDoNothing({ target: firstSchema.posts.id });
  db.insert(firstSchema.users)
    .values({ name: "a", email: "b" })
    // A primary key and a foreign key are columns like any other.
    .onConflictDoUpdate({
      target: firstSchema.users.email,
      set: { id: excluded(firstSchema.users.id) },
    });
  db.insert(firstSchema.posts)
    .values({ authorId: 1, title: "a" })
    .onConflictDoUpdate({
      target: firstSchema.posts.id,
      set: { authorId: excluded(firstSchema.posts.authorId) },
    });
  db.insert(firstSchema.users)
    .values({ name: "a", email: "b" })
    .onConflictDoUpdate({
      target: firstSchema.users.email,
      // @ts-expect-error excluded() of another table's column
      set: { name: excluded(firstSchema.posts.title) },
    });
  db.insert(firstSchema.users)
    .values({ name: "a", email: "b" })
    .onConflictDoUpdate({
      target: firstSchema.users.email,
      // @ts-expect-error excluded() of a column of another type
      set: { name: excluded(firstSchema.users.age) },
    });

  // --- returning -----------------------------------------------------------------

  const ret = db
    .update(firstSchema.users)
    .set({ name: "x" })
    .where(eq(firstSchema.users.id, 1))
    .returning({ id: firstSchema.users.id, bio: firstSchema.users.bio });
  expectTypeOf<Success<typeof ret>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly bio: Option.Option<string> }>
  >();
  expectTypeOf<Requires<typeof ret>>().toEqualTypeOf<never>();

  // --- transactions keep the effect's types --------------------------------------

  const tx = db.transaction(db.select().from(firstSchema.users).one());
  expectTypeOf<Success<typeof tx>>().toEqualTypeOf<Table.Select<typeof firstSchema.users>>();
  expectTypeOf<Failure<typeof tx>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();

  // --- derived schemas -----------------------------------------------------------

  const insert = Table.insertSchema(firstSchema.users);
  // The schema takes nullable columns as an `Option`; `Table.Insert` also takes the value.
  expectTypeOf<typeof insert.Type>().toExtend<Table.Insert<typeof firstSchema.users>>();
  const update = Table.updateSchema(firstSchema.posts);
  expectTypeOf<keyof typeof update.Type>().toEqualTypeOf<
    keyof Table.Select<typeof firstSchema.posts>
  >();

  // --- views and databases -------------------------------------------------------

  const published = View.make("pub", (queryBuilders) =>
    queryBuilders
      .select({ title: firstSchema.posts.title, author: firstSchema.users.name, n: count() })
      .from(firstSchema.posts)
      .innerJoin(firstSchema.users, eq(firstSchema.posts.authorId, firstSchema.users.id))
      .groupBy(firstSchema.posts.title, firstSchema.users.name),
  );
  expectTypeOf<Table.Select<typeof published>>().toEqualTypeOf<{
    readonly title: string;
    readonly author: string;
    readonly n: number;
  }>();
  const withView = Database.make("v", { ...firstSchema.app.objects, published });
  const vdb = clientOf(withView);
  vdb.select().from(published);
  // @ts-expect-error views cannot be written to
  vdb.insert(published);
  // @ts-expect-error a view from another database
  db.select().from(published);

  // --- comparisons inside select({...}) ----------------------------------------

  // A comparison with a plain value adds no tables, even where the expected
  // type is "an expression over any table" (fixed bug B5).
  const selected = db
    .select({
      old: gt(firstSchema.users.age, 30),
      id: eq(firstSchema.users.id, 1),
      known: isNull(firstSchema.users.bio),
    })
    .from(firstSchema.users);
  expectTypeOf<Requires<typeof selected>>().toEqualTypeOf<never>();
  // Selected comparisons are NULL when their operand can be (fixed bug B2).
  expectTypeOf<Success<typeof selected>>().toEqualTypeOf<
    ReadonlyArray<{
      readonly old: Option.Option<boolean>;
      readonly id: boolean;
      readonly known: boolean;
    }>
  >();

  // --- subqueries ----------------------------------------------------------------

  // A correlated subquery reads the enclosing query's tables: on its own it
  // cannot run, and it requires them of the query it is used in.
  const commented = db
    .select({ id: firstSchema.comments.id })
    .from(firstSchema.comments)
    .correlate(firstSchema.posts)
    .where(eq(firstSchema.comments.postId, firstSchema.posts.id));
  expectTypeOf<Requires<typeof commented>>().toEqualTypeOf<TableNotInQuery<"posts">>();
  expectTypeOf(exists(commented)).toEqualTypeOf<Expr<boolean, "posts">>();
  expectTypeOf(notExists(commented)).toEqualTypeOf<Expr<boolean, "posts">>();
  const discussed = db.select().from(firstSchema.posts).where(exists(commented));
  expectTypeOf<Requires<typeof discussed>>().toEqualTypeOf<never>();
  // @ts-expect-error the enclosing query does not have posts
  db.select().from(firstSchema.users).where(exists(commented));
  // Without correlate, a subquery is as strict as any query.
  db.select()
    .from(firstSchema.comments)
    // @ts-expect-error posts is not in this query
    .where(eq(firstSchema.comments.postId, firstSchema.posts.id));

  // scalar: one field, NULL when there is no row.
  const expr = scalar(
    db
      .select({ n: count() })
      .from(firstSchema.comments)
      .correlate(firstSchema.posts)
      .where(eq(firstSchema.comments.postId, firstSchema.posts.id)),
  );
  expectTypeOf(expr).toEqualTypeOf<Expr<Option.Option<number>, "posts">>();
  // @ts-expect-error two fields
  scalar(db.select({ a: firstSchema.users.id, b: firstSchema.users.name }).from(firstSchema.users));

  // inArray / notInArray take a one-field subquery of the same type.
  const ids = db.select({ id: firstSchema.comments.authorId }).from(firstSchema.comments);
  expectTypeOf(inArray(firstSchema.users.id, ids)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  expectTypeOf(notInArray(firstSchema.users.id, ids)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  // @ts-expect-error the subquery selects numbers
  inArray(firstSchema.users.name, ids);

  // A subquery in FROM / JOIN, under an alias, typed by its row.
  const top = db
    .select({ authorId: firstSchema.posts.authorId, views: max(firstSchema.posts.views) })
    .from(firstSchema.posts)
    .groupBy(firstSchema.posts.authorId)
    .as("top");
  expectTypeOf(top.views).toEqualTypeOf<
    Table.Column<"top", Schema.Codec<Option.Option<number>, any, never, never>, true, false>
  >();
  const joinedTop = db
    .select({ name: firstSchema.users.name, views: top.views })
    .from(firstSchema.users)
    .innerJoin(top, eq(top.authorId, firstSchema.users.id));
  expectTypeOf<Success<typeof joinedTop>>().toEqualTypeOf<
    ReadonlyArray<{ readonly name: string; readonly views: Option.Option<number> }>
  >();
  const fromTop = db.select().from(top);
  expectTypeOf<Success<typeof fromTop>>().toEqualTypeOf<
    ReadonlyArray<{ readonly authorId: number; readonly views: Option.Option<number> }>
  >();
  // A correlated subquery can only be joined laterally.
  const lateral = commented.as("c");
  // @ts-expect-error not a FROM source
  db.select().from(lateral);
  // @ts-expect-error needs a LATERAL join
  db.select().from(firstSchema.posts).innerJoin(lateral, eq(lateral.id, firstSchema.posts.id));
  db.select().from(Pg.Table.of(firstSchema.posts)).crossJoinLateral(lateral);
  // @ts-expect-error posts must come before it
  db.select().from(Pg.Table.of(firstSchema.users)).crossJoinLateral(lateral);
  // @ts-expect-error LATERAL joins are Postgres only: these tables are portable
  db.select().from(firstSchema.posts).crossJoinLateral(lateral);

  // --- row locks -----------------------------------------------------------------

  db.select()
    .from(firstSchema.posts)
    .innerJoin(firstSchema.users, eq(firstSchema.posts.authorId, firstSchema.users.id))
    .for("update", {
      of: [firstSchema.posts, firstSchema.users],
      skipLocked: true,
    });
  // @ts-expect-error comments is not in this query
  db.select().from(firstSchema.posts).for("update", { of: firstSchema.comments });
  // @ts-expect-error not a lock strength
  db.select().from(firstSchema.posts).for("exclusive");

  // --- sql fragments ---------------------------------------------------------------

  expectTypeOf(sql.raw("now()")).toExtend<Expr<unknown, never>>();
  expectTypeOf(sql.identifier("users")).toExtend<Expr<unknown, never>>();
  expectTypeOf(sql.join([firstSchema.users.id, firstSchema.posts.id, 1], sql`, `)).toExtend<
    Expr<unknown, "users" | "posts">
  >();
  expectTypeOf(sql.join([1, 2], sql`${firstSchema.comments.id}`)).toExtend<
    Expr<unknown, "comments">
  >();
  expectTypeOf(sql`${firstSchema.users.id}`.mapWith(Schema.Finite)).toEqualTypeOf<
    Expr<number, "users">
  >();
  expectTypeOf(sql`EXISTS ${commented}`).toExtend<Expr<unknown, "posts">>();

  // --- more operators ----------------------------------------------------------------

  expectTypeOf(ilike(firstSchema.users.bio, "%x%")).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  expectTypeOf(notIlike(firstSchema.users.name, "%x%")).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(notLike(firstSchema.users.name, "%x%")).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(notBetween(firstSchema.users.age, 1, 2)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  // @ts-expect-error ilike takes text
  ilike(firstSchema.users.id, "1");
  // A comparison with a nullable expression is NULL when it is.
  expectTypeOf(eq(firstSchema.posts.views, expr)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "posts">
  >();

  // --- repositories --------------------------------------------------------------

  const Users = Repository.make(db, firstSchema.users);
  const inserted = Users.insert({ name: "Ada", email: "a@x" });
  expectTypeOf<Success<typeof inserted>>().toEqualTypeOf<Table.Select<typeof firstSchema.users>>();
  expectTypeOf<Failure<typeof inserted>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | DatabaseError.ConstraintViolation
  >();
  const found = Users.findById(1);
  expectTypeOf<Failure<typeof found>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();
  expectTypeOf<Success<ReturnType<typeof Users.findByIdOption>>>().toEqualTypeOf<
    Option.Option<Table.Select<typeof firstSchema.users>>
  >();
  // @ts-expect-error the id has the primary key's type
  Users.findById("1");
  // @ts-expect-error insert needs the required columns
  Users.insert({ name: "Ada" });
  Users.update({ id: 1, name: "Ada L." });
  // @ts-expect-error update needs the primary key
  Users.update({ name: "Ada L." });
  // @ts-expect-error update checks column types
  Users.update({ id: 1, age: "old" });
  // @ts-expect-error soft delete needs a nullable timestamp column
  Repository.make(db, firstSchema.users, { softDelete: firstSchema.users.bio });
  // @ts-expect-error soft delete needs a nullable timestamp column (createdAt is not null)
  Repository.make(db, firstSchema.users, { softDelete: firstSchema.users.createdAt });
  const keyless = Table.make("keyless", { a: sqliteColumns.integer() });
  const pair = Table.make("pair", {
    a: sqliteColumns.integer().primaryKey(),
    b: sqliteColumns.integer().primaryKey(),
  });
  const tableKeyed = Table.make(
    "table_keyed",
    { a: sqliteColumns.integer(), b: sqliteColumns.integer() },
    (table) => [Constraint.primaryKey({ columns: [table.a, table.b] })],
  );
  const keyed = Database.make("k", { keyless, pair, tableKeyed });
  const kdb = clientOf(keyed);
  // @ts-expect-error a repository needs a primary key
  Repository.make(kdb, keyless);
  // @ts-expect-error composite primary keys are not supported yet
  Repository.make(kdb, pair);
  // @ts-expect-error a table-level composite key is not supported yet
  Repository.make(kdb, tableKeyed);
  // @ts-expect-error views cannot be written to
  Repository.make(vdb, published);
  // @ts-expect-error a table from another database
  Repository.make(db, keyless);

  // --- set operations ---------------------------------------------------------------

  const names = db
    .select({ id: firstSchema.users.id, name: firstSchema.users.name })
    .from(firstSchema.users);
  const titles = db
    .select({ name: firstSchema.posts.title, id: firstSchema.posts.id })
    .from(firstSchema.posts);
  const both = names.union(titles).orderBy("name", ["id", "desc"]).limit(5);
  expectTypeOf<Success<typeof both>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly name: string }>
  >();
  expectTypeOf<Requires<typeof both>>().toEqualTypeOf<never>();
  expectTypeOf<Success<ReturnType<typeof unionAll<typeof names, [typeof titles]>>>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly name: string }>
  >();
  // @ts-expect-error different fields
  names.union(db.select({ id: firstSchema.users.id }).from(firstSchema.users));
  names.union(
    // @ts-expect-error a field of another type
    db.select({ id: firstSchema.users.name, name: firstSchema.users.name }).from(firstSchema.users),
  );
  names.union(
    // @ts-expect-error a nullable field where the first query's is not
    db.select({ id: firstSchema.users.age, name: firstSchema.users.name }).from(firstSchema.users),
  );
  // @ts-expect-error not an output field
  names.union(titles).orderBy("title");

  // --- DISTINCT ON --------------------------------------------------------------------

  const latest = db
    .selectDistinctOn([firstSchema.posts.authorId], {
      author: firstSchema.posts.authorId,
      title: firstSchema.posts.title,
    })
    .from(Pg.Table.of(firstSchema.posts));
  expectTypeOf<Requires<typeof latest>>().toEqualTypeOf<never>();
  const offScope = db
    .selectDistinctOn([firstSchema.posts.authorId])
    .from(Pg.Table.of(firstSchema.users));
  expectTypeOf<Requires<typeof offScope>>().toEqualTypeOf<TableNotInQuery<"posts">>();
  const portable = db.selectDistinctOn([firstSchema.posts.authorId]).from(firstSchema.posts);
  expectTypeOf<Requires<typeof portable>>().toEqualTypeOf<TableNotInQuery<"(Postgres only)">>();

  // --- upserts with WHERE -----------------------------------------------------------

  db.insert(firstSchema.posts)
    .values({ authorId: 1, title: "t" })
    .onConflictDoUpdate({
      target: firstSchema.posts.id,
      set: { views: excluded(firstSchema.posts.views) },
      setWhere: gt(excluded(firstSchema.posts.views), firstSchema.posts.views),
    });
  db.insert(firstSchema.posts)
    .values({ authorId: 1, title: "t" })
    .onConflictDoUpdate({
      target: firstSchema.posts.id,
      set: { views: 1 },
      // @ts-expect-error users is not the inserted table
      setWhere: eq(firstSchema.users.id, 1),
    });

  // --- tables and columns by name ------------------------------------------------------

  // Every builder takes a table looked up by name; rows and values are untyped.
  Effect.gen(function* () {
    const byName = yield* Effect.fromOption(Database.table(firstSchema.app, "users"));
    const emailColumn = yield* Effect.fromOption(Table.column(byName, "email"));
    const foundByName = db.select().from(byName).where(eq(emailColumn, "a@example.com"));
    expectTypeOf<Requires<typeof foundByName>>().toEqualTypeOf<never>();
    db.insert(byName).values({ email: "x" });
    db.update(byName).set({ email: "x" }).where(eq(emailColumn, "x"));
    db.deleteFrom(byName).where(inArray(emailColumn, ["x"]));
    const other = Database.make("other", { t: Table.make("t", {}) });
    // @ts-expect-error a table of another database
    db.select().from(yield* Effect.fromOption(Database.table(other, "t")));
  });
};

// ---------------------------------------------------------------------------
// Client.Service
// ---------------------------------------------------------------------------

declare const serviceSchema: ReturnType<typeof makeSchema>;
declare const appPrimary: Layer.Layer<SqlClient.SqlClient, SqlError>;
declare const replicaLayer: Layer.Layer<SqlClient.SqlClient, "ReplicaError", "ReplicaConfig">;

declare const driverLayer: <R = never>(config: {
  readonly url: string;
  readonly onAcquire?: Effect.Effect<void, never, R>;
}) => Layer.Layer<SqlClient.SqlClient, SqlError, Exclude<R, Scope.Scope>>;
declare const otherLayer: Layer.Layer<"Other">;
declare const keepAlive: Effect.Effect<void, never, "KeepAlive">;

// Type checks only: the declared values do not exist at run time.
export const serviceTypes = () => {
  const serviceEvents = Table.make("events", { id: Sqlite.Column.integer().autoIncrement() });
  const serviceAnalytics = Database.make("analytics", { events: serviceEvents });
  class ServiceDb extends Client.Service<ServiceDb>()("types/Db", [
    serviceSchema.app,
    serviceAnalytics,
  ]) {}

  const serviceLayer = ServiceDb.layer({
    app: { primary: appPrimary, replicas: [replicaLayer] },
    analytics: appPrimary,
  });
  expectTypeOf(serviceLayer).toEqualTypeOf<
    Layer.Layer<ServiceDb | SqlClient.SqlClient, SqlError | "ReplicaError", "ReplicaConfig">
  >();
  expectTypeOf(ServiceDb.layerFromEnv).toEqualTypeOf<
    Layer.Layer<ServiceDb, never, SqlClient.SqlClient>
  >();

  // A driver's `layer(config)`, generic in the requirements its config adds: written in place
  // it types the same as bound to a `const` first.
  const inline = ServiceDb.layer({
    app: driverLayer({ url: "app" }),
    analytics: { primary: driverLayer({ url: "a" }), replicas: [driverLayer({ url: "b" })] },
  });
  expectTypeOf(inline).toEqualTypeOf<
    Layer.Layer<ServiceDb | SqlClient.SqlClient, SqlError, never>
  >();
  const needsKeepAlive = ServiceDb.layer({
    app: driverLayer({ url: "app", onAcquire: keepAlive }),
    analytics: driverLayer({ url: "a" }),
  });
  expectTypeOf(needsKeepAlive).toEqualTypeOf<
    Layer.Layer<ServiceDb | SqlClient.SqlClient, SqlError, "KeepAlive">
  >();

  // @ts-expect-error every declared database needs a connection
  ServiceDb.layer({ app: appPrimary });
  // @ts-expect-error a layer that provides no SqlClient
  ServiceDb.layer({ app: otherLayer, analytics: appPrimary });
  // @ts-expect-error a replica that provides no SqlClient
  ServiceDb.layer({ app: { primary: appPrimary, replicas: [otherLayer] }, analytics: appPrimary });
  // @ts-expect-error a database the service does not declare
  ServiceDb.layer({ app: appPrimary, analytics: appPrimary, billing: appPrimary });

  const serviceProgram = Effect.fn("serviceProgram")(function* () {
    const db = yield* ServiceDb;
    expectTypeOf(db.app.sql).toEqualTypeOf<SqlClient.SqlClient>();
    expectTypeOf(db.analytics.database).toEqualTypeOf<typeof serviceAnalytics>();
    db.analytics.select().from(serviceEvents);
    // @ts-expect-error users lives in app, not analytics
    db.analytics.select().from(serviceSchema.users);
    return yield* db.select().from(serviceEvents);
  });
  expectTypeOf<Requires<ReturnType<typeof serviceProgram>>>().toEqualTypeOf<ServiceDb>();
};
