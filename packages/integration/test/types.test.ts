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

const s = makeSchema(sqliteColumns);
const p = makeSchema(pgColumns);

/** A client over any declared database, for types only. */
declare const clientOf: <D extends Database.AnyDatabase>(database: D) => Client.Client<D>;

// Never called: only type checked.
export const typeTests = (db: Client.Client<typeof s.app>) => {
  // --- the shared schema has the same row types on both dialects -------------

  expectTypeOf<Table.Select<typeof s.users>>().toEqualTypeOf<Table.Select<typeof p.users>>();
  expectTypeOf<Table.Insert<typeof s.posts>>().toEqualTypeOf<Table.Insert<typeof p.posts>>();
  expectTypeOf<Table.Select<typeof s.samples>>().toEqualTypeOf<{
    readonly id: number;
    readonly int: Option.Option<number>;
    readonly real: Option.Option<number>;
    readonly text: Option.Option<string>;
    readonly bool: Option.Option<boolean>;
    readonly ts: Option.Option<DateTime.Utc>;
    readonly choice: Option.Option<"a" | "b" | "c">;
  }>();

  // Everything with a default, autoIncrement, defaultFn or NULL is optional on insert.
  expectTypeOf<Table.Insert<typeof s.defaults>>().toEqualTypeOf<{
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
  expectTypeOf(eq(s.users.age, 3)).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  expectTypeOf(eq(s.users.id, 3)).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(eq(s.posts.reviewerId, s.users.id)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "posts" | "users">
  >();
  expectTypeOf(isNull(s.users.age)).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(and(eq(s.users.id, 1), eq(s.posts.id, 2))).toEqualTypeOf<
    Expr<boolean, "users" | "posts">
  >();
  expectTypeOf(or(eq(s.users.id, 1), gt(s.users.age, 2))).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  expectTypeOf(not(like(s.users.bio, "%"))).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  expectTypeOf(or()).toEqualTypeOf<Expr<boolean, never>>();
  // Every comparison is a Predicate, so where() takes it.
  expectTypeOf(eq(s.users.age, 3)).toExtend<Predicate<"users">>();
  inArray(s.users.id, [1, 2]);
  // @ts-expect-error inArray elements are typed by the column
  inArray(s.users.id, ["1"]);
  // @ts-expect-error inArray never takes null
  inArray(s.users.age, [null]);
  between(s.posts.views, 1, 10);
  // @ts-expect-error between bounds are typed by the column
  between(s.posts.views, "a", "z");
  like(s.users.bio, "%x%");
  // @ts-expect-error like is for strings
  like(s.users.age, "%1%");
  isNull(s.users.bio);
  // @ts-expect-error comparing with null is isNull's job
  eq(s.users.bio, null);
  // @ts-expect-error literal columns compare with their literals only
  eq(s.posts.status, "deleted");
  eq(s.posts.status, "archived");

  // --- aggregates ----------------------------------------------------------------

  const agg = db
    .select({
      n: count(),
      c: count(s.users.bio),
      d: countDistinct(s.users.age),
      sum: sum(s.users.age),
      avg: avg(s.users.age),
      min: min(s.users.name),
      max: max(s.users.createdAt),
    })
    .from(s.users);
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
  sum(s.users.name);
  // @ts-expect-error avg is for numbers
  avg(s.users.createdAt);

  // having / groupBy are scoped to the query's tables.
  db.select({ n: count() }).from(s.posts).groupBy(s.posts.authorId).having(gt(count(), 1));
  // @ts-expect-error users is not in this query
  db.select({ n: count() }).from(s.posts).having(gt(s.users.id, 1));

  // --- selectDistinct, first, one -----------------------------------------------

  const distinct = db.selectDistinct({ status: s.posts.status }).from(s.posts);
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

  const raw = sql`length(${s.users.name})`;
  expectTypeOf(raw.as(Schema.Finite)).toEqualTypeOf<
    import("@thomasfosterau/effect-orm/Expr").Expr<number, "users">
  >();
  // A raw fragment over posts still cannot sneak into a users query.
  const foreign = sql`${s.posts.id} = 1`.as(Schema.Boolean);
  // @ts-expect-error posts is not in this query
  db.select().from(s.users).where(foreign);

  // --- optional conditions -------------------------------------------------------

  const maybe = [eq(s.users.id, 1)][1];
  db.select()
    .from(s.users)
    .where(and(maybe, or(maybe, undefined)))
    .where(maybe);
  db.select()
    .from(s.users)
    // @ts-expect-error posts is not in this query, whatever else is optional
    .where(and(maybe, eq(s.posts.id, 1)));
  // @ts-expect-error a delete needs a condition, or .all()
  db.deleteFrom(s.users).where(maybe);
  // @ts-expect-error an update needs a condition, or .all()
  db.update(s.users).set({ name: "a" }).where(maybe);

  // --- upserts -------------------------------------------------------------------

  db.insert(s.users)
    .values({ name: "a", email: "b" })
    .onConflictDoUpdate({ target: s.users.email, set: { name: excluded(s.users.name) } });
  db.insert(s.users)
    .values({ name: "a", email: "b" })
    // @ts-expect-error the conflict target must be a column of the inserted table
    .onConflictDoNothing({ target: s.posts.id });
  db.insert(s.users)
    .values({ name: "a", email: "b" })
    // A primary key and a foreign key are columns like any other.
    .onConflictDoUpdate({ target: s.users.email, set: { id: excluded(s.users.id) } });
  db.insert(s.posts)
    .values({ authorId: 1, title: "a" })
    .onConflictDoUpdate({ target: s.posts.id, set: { authorId: excluded(s.posts.authorId) } });
  db.insert(s.users)
    .values({ name: "a", email: "b" })
    // @ts-expect-error excluded() of another table's column
    .onConflictDoUpdate({ target: s.users.email, set: { name: excluded(s.posts.title) } });
  db.insert(s.users)
    .values({ name: "a", email: "b" })
    // @ts-expect-error excluded() of a column of another type
    .onConflictDoUpdate({ target: s.users.email, set: { name: excluded(s.users.age) } });

  // --- returning -----------------------------------------------------------------

  const ret = db
    .update(s.users)
    .set({ name: "x" })
    .where(eq(s.users.id, 1))
    .returning({ id: s.users.id, bio: s.users.bio });
  expectTypeOf<Success<typeof ret>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly bio: Option.Option<string> }>
  >();
  expectTypeOf<Requires<typeof ret>>().toEqualTypeOf<never>();

  // --- transactions keep the effect's types --------------------------------------

  const tx = db.transaction(db.select().from(s.users).one());
  expectTypeOf<Success<typeof tx>>().toEqualTypeOf<Table.Select<typeof s.users>>();
  expectTypeOf<Failure<typeof tx>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();

  // --- derived schemas -----------------------------------------------------------

  const insert = Table.insertSchema(s.users);
  // The schema takes nullable columns as an `Option`; `Table.Insert` also takes the value.
  expectTypeOf<typeof insert.Type>().toExtend<Table.Insert<typeof s.users>>();
  const update = Table.updateSchema(s.posts);
  expectTypeOf<keyof typeof update.Type>().toEqualTypeOf<keyof Table.Select<typeof s.posts>>();

  // --- views and databases -------------------------------------------------------

  const published = View.make("pub", (q) =>
    q
      .select({ title: s.posts.title, author: s.users.name, n: count() })
      .from(s.posts)
      .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
      .groupBy(s.posts.title, s.users.name),
  );
  expectTypeOf<Table.Select<typeof published>>().toEqualTypeOf<{
    readonly title: string;
    readonly author: string;
    readonly n: number;
  }>();
  const withView = Database.make("v", { ...s.app.objects, published });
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
    .select({ old: gt(s.users.age, 30), id: eq(s.users.id, 1), known: isNull(s.users.bio) })
    .from(s.users);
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
    .select({ id: s.comments.id })
    .from(s.comments)
    .correlate(s.posts)
    .where(eq(s.comments.postId, s.posts.id));
  expectTypeOf<Requires<typeof commented>>().toEqualTypeOf<TableNotInQuery<"posts">>();
  expectTypeOf(exists(commented)).toEqualTypeOf<Expr<boolean, "posts">>();
  expectTypeOf(notExists(commented)).toEqualTypeOf<Expr<boolean, "posts">>();
  const discussed = db.select().from(s.posts).where(exists(commented));
  expectTypeOf<Requires<typeof discussed>>().toEqualTypeOf<never>();
  // @ts-expect-error the enclosing query does not have posts
  db.select().from(s.users).where(exists(commented));
  // Without correlate, a subquery is as strict as any query.
  // @ts-expect-error posts is not in this query
  db.select().from(s.comments).where(eq(s.comments.postId, s.posts.id));

  // scalar: one field, NULL when there is no row.
  const n = scalar(
    db
      .select({ n: count() })
      .from(s.comments)
      .correlate(s.posts)
      .where(eq(s.comments.postId, s.posts.id)),
  );
  expectTypeOf(n).toEqualTypeOf<Expr<Option.Option<number>, "posts">>();
  // @ts-expect-error two fields
  scalar(db.select({ a: s.users.id, b: s.users.name }).from(s.users));

  // inArray / notInArray take a one-field subquery of the same type.
  const ids = db.select({ id: s.comments.authorId }).from(s.comments);
  expectTypeOf(inArray(s.users.id, ids)).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  expectTypeOf(notInArray(s.users.id, ids)).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  // @ts-expect-error the subquery selects numbers
  inArray(s.users.name, ids);

  // A subquery in FROM / JOIN, under an alias, typed by its row.
  const top = db
    .select({ authorId: s.posts.authorId, views: max(s.posts.views) })
    .from(s.posts)
    .groupBy(s.posts.authorId)
    .as("top");
  expectTypeOf(top.views).toEqualTypeOf<
    Table.Column<"top", Schema.Codec<Option.Option<number>, any, never, never>, true, false>
  >();
  const joinedTop = db
    .select({ name: s.users.name, views: top.views })
    .from(s.users)
    .innerJoin(top, eq(top.authorId, s.users.id));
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
  db.select().from(s.posts).innerJoin(lateral, eq(lateral.id, s.posts.id));
  db.select().from(Pg.Table.of(s.posts)).crossJoinLateral(lateral);
  // @ts-expect-error posts must come before it
  db.select().from(Pg.Table.of(s.users)).crossJoinLateral(lateral);
  // @ts-expect-error LATERAL joins are Postgres only: these tables are portable
  db.select().from(s.posts).crossJoinLateral(lateral);

  // --- row locks -----------------------------------------------------------------

  db.select()
    .from(s.posts)
    .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
    .for("update", {
      of: [s.posts, s.users],
      skipLocked: true,
    });
  // @ts-expect-error comments is not in this query
  db.select().from(s.posts).for("update", { of: s.comments });
  // @ts-expect-error not a lock strength
  db.select().from(s.posts).for("exclusive");

  // --- sql fragments ---------------------------------------------------------------

  expectTypeOf(sql.raw("now()")).toExtend<Expr<unknown, never>>();
  expectTypeOf(sql.identifier("users")).toExtend<Expr<unknown, never>>();
  expectTypeOf(sql.join([s.users.id, s.posts.id, 1], sql`, `)).toExtend<
    Expr<unknown, "users" | "posts">
  >();
  expectTypeOf(sql.join([1, 2], sql`${s.comments.id}`)).toExtend<Expr<unknown, "comments">>();
  expectTypeOf(sql`${s.users.id}`.mapWith(Schema.Finite)).toEqualTypeOf<Expr<number, "users">>();
  expectTypeOf(sql`EXISTS ${commented}`).toExtend<Expr<unknown, "posts">>();

  // --- more operators ----------------------------------------------------------------

  expectTypeOf(ilike(s.users.bio, "%x%")).toEqualTypeOf<Expr<Option.Option<boolean>, "users">>();
  expectTypeOf(notIlike(s.users.name, "%x%")).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(notLike(s.users.name, "%x%")).toEqualTypeOf<Expr<boolean, "users">>();
  expectTypeOf(notBetween(s.users.age, 1, 2)).toEqualTypeOf<
    Expr<Option.Option<boolean>, "users">
  >();
  // @ts-expect-error ilike takes text
  ilike(s.users.id, "1");
  // A comparison with a nullable expression is NULL when it is.
  expectTypeOf(eq(s.posts.views, n)).toEqualTypeOf<Expr<Option.Option<boolean>, "posts">>();

  // --- repositories --------------------------------------------------------------

  const Users = Repository.make(db, s.users);
  const inserted = Users.insert({ name: "Ada", email: "a@x" });
  expectTypeOf<Success<typeof inserted>>().toEqualTypeOf<Table.Select<typeof s.users>>();
  expectTypeOf<Failure<typeof inserted>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | DatabaseError.ConstraintViolation
  >();
  const found = Users.findById(1);
  expectTypeOf<Failure<typeof found>>().toEqualTypeOf<
    SqlError | EncodeError | DecodeError | Cause.NoSuchElementError
  >();
  expectTypeOf<Success<ReturnType<typeof Users.findByIdOption>>>().toEqualTypeOf<
    Option.Option<Table.Select<typeof s.users>>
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
  Repository.make(db, s.users, { softDelete: s.users.bio });
  // @ts-expect-error soft delete needs a nullable timestamp column (createdAt is not null)
  Repository.make(db, s.users, { softDelete: s.users.createdAt });
  const keyless = Table.make("keyless", { a: sqliteColumns.integer() });
  const pair = Table.make("pair", {
    a: sqliteColumns.integer().primaryKey(),
    b: sqliteColumns.integer().primaryKey(),
  });
  const tableKeyed = Table.make(
    "table_keyed",
    { a: sqliteColumns.integer(), b: sqliteColumns.integer() },
    (t) => [Constraint.primaryKey({ columns: [t.a, t.b] })],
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

  const names = db.select({ id: s.users.id, name: s.users.name }).from(s.users);
  const titles = db.select({ name: s.posts.title, id: s.posts.id }).from(s.posts);
  const both = names.union(titles).orderBy("name", ["id", "desc"]).limit(5);
  expectTypeOf<Success<typeof both>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly name: string }>
  >();
  expectTypeOf<Requires<typeof both>>().toEqualTypeOf<never>();
  expectTypeOf<Success<ReturnType<typeof unionAll<typeof names, [typeof titles]>>>>().toEqualTypeOf<
    ReadonlyArray<{ readonly id: number; readonly name: string }>
  >();
  // @ts-expect-error different fields
  names.union(db.select({ id: s.users.id }).from(s.users));
  // @ts-expect-error a field of another type
  names.union(db.select({ id: s.users.name, name: s.users.name }).from(s.users));
  // @ts-expect-error a nullable field where the first query's is not
  names.union(db.select({ id: s.users.age, name: s.users.name }).from(s.users));
  // @ts-expect-error not an output field
  names.union(titles).orderBy("title");

  // --- DISTINCT ON --------------------------------------------------------------------

  const latest = db
    .selectDistinctOn([s.posts.authorId], { author: s.posts.authorId, title: s.posts.title })
    .from(Pg.Table.of(s.posts));
  expectTypeOf<Requires<typeof latest>>().toEqualTypeOf<never>();
  const offScope = db.selectDistinctOn([s.posts.authorId]).from(Pg.Table.of(s.users));
  expectTypeOf<Requires<typeof offScope>>().toEqualTypeOf<TableNotInQuery<"posts">>();
  const portable = db.selectDistinctOn([s.posts.authorId]).from(s.posts);
  expectTypeOf<Requires<typeof portable>>().toEqualTypeOf<TableNotInQuery<"(Postgres only)">>();

  // --- upserts with WHERE -----------------------------------------------------------

  db.insert(s.posts)
    .values({ authorId: 1, title: "t" })
    .onConflictDoUpdate({
      target: s.posts.id,
      set: { views: excluded(s.posts.views) },
      setWhere: gt(excluded(s.posts.views), s.posts.views),
    });
  db.insert(s.posts)
    .values({ authorId: 1, title: "t" })
    .onConflictDoUpdate({
      target: s.posts.id,
      set: { views: 1 },
      // @ts-expect-error users is not the inserted table
      setWhere: eq(s.users.id, 1),
    });

  // --- tables and columns by name ------------------------------------------------------

  // Every builder takes a table looked up by name; rows and values are untyped.
  Effect.gen(function* () {
    const byName = yield* Effect.fromOption(Database.table(s.app, "users"));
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
