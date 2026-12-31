/**
 * Batched lookups, on `effect/sql`'s `SqlResolver`.
 *
 * Concurrent lookups through one resolver share a single query, which binds
 * the keys as one parameter:
 *
 *     const userById = Resolver.findById(db, users)
 *     const [ada, bob] = yield* Effect.all([userById.execute(1), userById.execute(2)], {
 *       concurrency: "unbounded",
 *     })
 *     // SELECT ... FROM "users" WHERE "users"."id" = ANY($1)                  (Postgres)
 *     // SELECT ... FROM "users" WHERE "users"."id" IN (SELECT value FROM json_each(?))  (SQLite)
 *
 *     const postsByAuthor = Resolver.grouped(db, posts, posts.authorId)
 *     yield* Effect.forEach(authors, (a) => postsByAuthor.execute(a.id), { concurrency: "unbounded" })
 *
 * The queries are ordinary builder queries, so they run on the database
 * that declares the table, read from a replica outside transactions, and
 * read from the primary inside one or under `Client.primary`.
 * Lookups are only batched with others in the same transaction (as
 * `SqlResolver` does) and with the same `Client.primary` setting and request.
 *
 * Make a resolver once (e.g. when you build a service) and share it: each
 * resolver batches only its own lookups.
 */
import * as Array from "effect/Array";
import type { MutableRow } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Schema from "effect/Schema";
import * as SqlResolver from "effect/sql/SqlResolver";
import { type QueryError, ReadFromPrimary, RequestWrites } from "./Connection.ts";
import type * as Database from "./Database.ts";
import { type Expr, inArray, type NonNull, type OrderTerm, type Predicate } from "./Expr.ts";
import { keyPredicates } from "./internal/keys.ts";
import type { SelectBuilder } from "./Query.ts";
import * as Table from "./Table.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A key column's value, unwrapped from the `Option` a nullable column reads as. */
const keyOf = (value: unknown): unknown =>
  Option.isOption(value) ? Option.getOrUndefined(value) : value;

/** Anything with Drizzle-style `select()`: a `Client`, or one of its `databases`. */
export interface Queryable<Dbs extends Database.AnyDatabase> {
  select(): SelectBuilder<undefined, Dbs>;
}

/** The table must belong to exactly one of the client's databases. */
type Target<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [Dbs] extends [never]
  ? unknown
  : Database.Routable<T, Dbs>;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

type PrimaryKeyKeys<T extends Table.AnyTable> = {
  [K in keyof Table.Columns<T>]: Table.Columns<T>[K] extends { readonly _PrimaryKey: true }
    ? K
    : never;
}[keyof Table.Columns<T>];

/** The type of the table's primary key, or `never` unless it has exactly one primary key column. */
export type PrimaryKey<T extends Table.AnyTable> = [PrimaryKeyKeys<T>] extends [never]
  ? never
  : true extends IsUnion<PrimaryKeyKeys<T>>
    ? never
    : Table.ColumnType<Table.Columns<T>[PrimaryKeyKeys<T>]>;

export interface Options {
  /**
   * The most keys in one batch. Beyond it, lookups are split over several
   * batches. Defaults to 1000. A batch of string or integer keys binds them
   * as one parameter (`= ANY($1)` on Postgres, `json_each(?)` on SQLite);
   * other keys are listed in `IN (...)` chunks that stay within D1's 100
   * bound parameters.
   */
  readonly batchSize?: number;
}

/** A batched lookup of one row by a unique key. */
export interface FindBy<K, A> {
  /** The row with key `key`, or `NoSuchElementError` when there is none. */
  readonly execute: (key: K) => Effect.Effect<A, QueryError | Cause.NoSuchElementError>;
  /** The row with key `key`, if there is one. */
  readonly executeOption: (key: K) => Effect.Effect<Option.Option<A>, QueryError>;
  /** The underlying `SqlResolver`, e.g. to add `RequestResolver.withCache`. */
  readonly resolver: RequestResolver.RequestResolver<
    SqlResolver.SqlRequest<K, A, QueryError | Cause.NoSuchElementError, never>
  >;
}

/** A batched lookup of every row with a given key: one-to-many. */
export interface Grouped<K, A> {
  /** The rows with key `key`; empty when there are none. */
  readonly execute: (key: K) => Effect.Effect<ReadonlyArray<A>, QueryError>;
  /** The underlying `SqlResolver`. It fails with `NoSuchElementError` for a key with no rows. */
  readonly resolver: RequestResolver.RequestResolver<
    SqlResolver.SqlRequest<K, Array.NonEmptyArray<A>, QueryError | Cause.NoSuchElementError, never>
  >;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Keys and rows are already in their decoded form: the builders encode
 * parameters and decode rows themselves. So `SqlResolver`'s schemas pass
 * values through as they are.
 */
// SAFETY: `Schema.Unknown` passes every value through unchanged, so it decodes and encodes `A` as
// `A`.
const passthrough = <A>(): Schema.Codec<A, A> => Schema.Unknown as any;

/**
 * Keep `SqlResolver`'s batch key (the active transaction), and also keep
 * lookups under `Client.primary`, and lookups from different requests
 * (`Client.request`, whose writes send reads to the primary), apart from
 * the rest: a batch runs with its first lookup's context, which decides
 * primary or replica.
 */
const byReadTarget = <A extends Request.Any>(
  resolver: RequestResolver.RequestResolver<A>,
): RequestResolver.RequestResolver<A> =>
  RequestResolver.grouped(resolver, (entry) => [
    resolver.batchKey(entry),
    Context.get(entry.context, ReadFromPrimary),
    Context.get(entry.context, RequestWrites),
  ]);

const limit = <A extends Request.Any>(
  resolver: RequestResolver.RequestResolver<A>,
  options?: Options,
): RequestResolver.RequestResolver<A> =>
  RequestResolver.batchN(byReadTarget(resolver), options?.batchSize ?? 1000);

/**
 * `SqlResolver` adds `SchemaError` for its request and result schemas. Ours
 * pass values through unchecked, so it cannot happen.
 */
const noSchemaError = <A, E, R>(effect: Effect.Effect<A, E | Schema.SchemaError, R>) =>
  // SAFETY: the defect handler removes every `SchemaError` from the error channel.
  Effect.catchIf(
    effect,
    (entry): entry is Schema.SchemaError => Schema.isSchemaError(entry),
    (error) => Effect.die(error),
  ) as Effect.Effect<A, Exclude<E, Schema.SchemaError>, R>;

const columnOf = (table: Table.AnyTable, column: Table.AnyColumn): Table.AnyColumn => {
  const own = Table.meta(table).columns[column.key];
  if (own === undefined || own.name !== column.name || column.table !== Table.meta(table).name) {
    throw new DeclarationError({
      message: `Column "${column.table}"."${column.name}" is not a column of "${Table.meta(table).name}"`,
    });
  }
  return own;
};

const selectWhereIn = (
  db: Queryable<any>,
  table: Table.AnyTable,
  column: Table.AnyColumn,
  orderBy: ReadonlyArray<OrderTerm<any> | Expr<unknown, any>>,
) => {
  // SAFETY: `columnOf` checked that `column` is a column of `table`, which the caller's client
  // accepts.
  const from = db.select().from(table as any);
  const where = (predicate: Predicate<string>) => from.where(predicate).orderBy(...orderBy);
  return (keys: ReadonlyArray<unknown>) =>
    Effect.map(
      Effect.forEach(
        keyPredicates(
          column,
          keys,
          // SAFETY: the keys are values of `column`.
          () => where(inArray(column, [keys[0]] as ReadonlyArray<any>)).toSQL().params.length - 1,
        ),
        (predicate) =>
          // SAFETY: a `select()` of the whole table yields its rows.
          where(predicate).asEffect() as Effect.Effect<ReadonlyArray<MutableRow>, QueryError>,
        { concurrency: 1 },
      ),
      Array.flatten,
    );
};

// ---------------------------------------------------------------------------
// Resolvers
// ---------------------------------------------------------------------------

/**
 * Look rows up by `column`, which should be unique (when it is not, one of
 * the matching rows is returned). Concurrent lookups share one query.
 *
 *     const userByEmail = Resolver.findBy(db, users, users.email)
 *     yield* userByEmail.execute("ada@example.com")
 */
export const findBy = <
  Dbs extends Database.AnyDatabase,
  T extends Table.AnyTable,
  C extends Table.Columns<T>[keyof Table.Columns<T>],
>(
  db: Queryable<Dbs>,
  table: T & Target<T, Dbs>,
  column: C,
  options?: Options,
): FindBy<NonNull<Table.ColumnType<C>>, Table.Select<T>> => {
  const col = columnOf(table, column);
  const query = selectWhereIn(db, table, col, []);
  const resolver = limit(
    SqlResolver.findById({
      Id: passthrough<unknown>(),
      Result: passthrough<MutableRow>(),
      ResultId: (row) => keyOf(row[col.key]),
      execute: query,
    }),
    options,
  );
  const execute = (key: unknown) => noSchemaError(SqlResolver.request(key, resolver));
  // SAFETY: the resolver looks rows up by the column's values; `FindBy` types them at the call
  // site.
  return {
    execute,
    executeOption: (key) => Effect.catchNoSuchElement(execute(key)),
    resolver,
  } as FindBy<any, any>;
};

/**
 * Look rows up by primary key. Concurrent lookups share one query. The
 * table needs exactly one primary key column.
 *
 *     const userById = Resolver.findById(db, users)
 *     yield* userById.execute(1)        // NoSuchElementError when missing
 *     yield* userById.executeOption(1)  // Option
 */
export const findById = <Dbs extends Database.AnyDatabase, T extends Table.AnyTable>(
  db: Queryable<Dbs>,
  table: T & Target<T, Dbs>,
  options?: Options,
): FindBy<PrimaryKey<T>, Table.Select<T>> => {
  const pk = Table.requirePrimaryKey(table, "Resolver.findById");
  // SAFETY: the primary key column is a column of `table`, and its rows are the table's.
  return findBy(db as Queryable<any>, table as any, pk as any, options) as any;
};

export interface GroupedOptions<T extends Table.AnyTable> extends Options {
  /** The order of each group's rows, e.g. `[desc(posts.createdAt)]`. */
  readonly orderBy?: ReadonlyArray<OrderTerm<Table.Name<T>> | Expr<unknown, Table.Name<T>>>;
}

/**
 * Look up every row with a given value of `column`, for one-to-many
 * relations. Concurrent lookups share one query; a key with no rows gets
 * an empty array.
 *
 *     const postsByAuthor = Resolver.grouped(db, posts, posts.authorId, {
 *       orderBy: [desc(posts.id)],
 *     })
 *     yield* postsByAuthor.execute(ada.id)   // ReadonlyArray<Post>
 */
export const grouped = <
  Dbs extends Database.AnyDatabase,
  T extends Table.AnyTable,
  C extends Table.Columns<T>[keyof Table.Columns<T>],
>(
  db: Queryable<Dbs>,
  table: T & Target<T, Dbs>,
  column: C,
  options?: GroupedOptions<T>,
): Grouped<NonNull<Table.ColumnType<C>>, Table.Select<T>> => {
  const col = columnOf(table, column);
  const query = selectWhereIn(db, table, col, options?.orderBy ?? []);
  const resolver = limit(
    SqlResolver.grouped({
      Request: passthrough<unknown>(),
      RequestGroupKey: (key) => key,
      Result: passthrough<MutableRow>(),
      ResultGroupKey: (row) => keyOf(row[col.key]),
      execute: query,
    }),
    options,
  );
  // SAFETY: the resolver groups rows by the column's values; `Grouped` types them at the call site.
  return {
    execute: (key: unknown) =>
      noSchemaError(SqlResolver.request(key, resolver)).pipe(
        Effect.catchTag("NoSuchElementError", () => Effect.succeed([])),
      ),
    resolver,
  } as Grouped<any, any>;
};
