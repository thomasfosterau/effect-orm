/**
 * Repositories: typed CRUD by primary key over one table, the effect-orm
 * equivalent of `effect/unstable/sql`'s `SqlModel.makeRepository`.
 *
 *     const Users = Repository.make(db, users, { softDelete: users.deletedAt })
 *
 *     const ada = yield* Users.insert({ name: "Ada", email: "a@x" })  // Table.Select<users>
 *     yield* Users.update({ id: ada.id, name: "Ada L." })             // partial, by primary key
 *     yield* Users.findById(ada.id)                                   // NoSuchElementError if missing
 *     yield* Users.findByIdOption(ada.id)                             // Option
 *     yield* Users.delete(ada.id)                                     // sets deletedAt
 *     Users.reactiveById(ada.id)                                      // Stream<Option<row>>
 *
 * A repository is a thin layer over the client's query builders, so it
 * behaves exactly like them:
 *
 * - it runs on the database that declares the table, reading from a replica
 *   and writing to the primary;
 * - inside `db.transaction(...)` (or `sql.withTransaction` on the same
 *   `SqlClient`) every call joins the transaction, and its reads go to the
 *   primary so they see the transaction's writes;
 * - its writes invalidate `Reactivity` row keys (`{ users: [id] }`), after
 *   the commit inside a transaction, and `reactiveById` listens to them;
 * - concurrent `findById` / `findByIdOption` calls are batched into one
 *   query through `Resolver.findById`;
 * - it fails with the same errors (`SqlError`, `EncodeError`,
 *   `DecodeError`, and `Cause.NoSuchElementError` for a missing row, as
 *   `SqlModel.makeRepository` does; writes also `DatabaseError.ConstraintViolation`).
 *
 * Types come from the table: `Table.Insert`, `Table.Select`, and the type of
 * its single primary key column. A table without exactly one column marked
 * `.primaryKey()` (or `.autoIncrement()`), or a view, is a type error; so is
 * a table whose key is a table-level `Constraint.primaryKey`, for now.
 */
import * as DateTime from "effect/DateTime";
import type { MutableRow } from "./internal/row.ts";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { SqlError } from "effect/sql/SqlError";
import type * as Client from "./Client.ts";
import type { EncodeError, QueryError, WriteError } from "./Connection.ts";
import type { ConstraintViolation } from "./DatabaseError.ts";
import type * as Database from "./Database.ts";
import {
  and,
  eq,
  type ExprType,
  type IsNullable,
  isNull,
  type NonNull,
  type Predicate,
} from "./Expr.ts";
import * as Resolver from "./Resolver.ts";
import * as Table from "./Table.ts";
import * as Record from "effect/Record";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/** The key of the table's primary key column(s). */
export type PrimaryKey<T extends Table.AnyTable> = {
  [K in keyof Table.Columns<T>]: Table.Columns<T>[K] extends { readonly _PrimaryKey: true }
    ? K
    : never;
}[keyof Table.Columns<T>];

/** The type of the table's primary key. */
export type Id<T extends Table.AnyTable> = NonNull<ExprType<Table.Columns<T>[PrimaryKey<T>]>>;

/**
 * `unknown` when `T` has exactly one primary key column, otherwise a message
 * that shows up in the type error.
 */
export type SinglePrimaryKey<T extends Table.AnyTable> = [PrimaryKey<T>] extends [never]
  ? `"${Table.SqlName<T>}" has no column marked .primaryKey() or .autoIncrement(), which a repository needs (a table-level Constraint.primaryKey is not supported yet).`
  : true extends IsUnion<PrimaryKey<T>>
    ? `"${Table.SqlName<T>}" has a composite primary key, which repositories do not support yet.`
    : unknown;

/** What `update` takes: the primary key, and the columns to change. */
export type Update<T extends Table.AnyTable> = {
  readonly [K in PrimaryKey<T>]: Id<T>;
} & Omit<Table.Update<T>, PrimaryKey<T>>;

/** Columns that can mark a row as deleted: a nullable timestamp. */
export type SoftDeleteColumn<T extends Table.AnyTable> = {
  [K in keyof Table.Columns<T>]: IsNullable<ExprType<Table.Columns<T>[K]>> extends true
    ? Option.Option<DateTime.Utc> extends ExprType<Table.Columns<T>[K]>
      ? Table.Columns<T>[K]
      : never
    : never;
}[keyof Table.Columns<T>];

export interface Options<T extends Table.AnyTable> {
  /**
   * A nullable timestamp column of the table. When set, `delete` stamps it
   * with the current time instead of deleting the row, and `findById`,
   * `findByIdOption`, `update` and `delete` ignore rows where it is set.
   */
  readonly softDelete?: SoftDeleteColumn<T>;
  /** Prefix of the spans around each method. Defaults to `<table>Repository`. */
  readonly spanPrefix?: string;
  /**
   * The most ids in one batched `findById` query (see `Resolver.findById`).
   * Defaults to 1000.
   */
  readonly batchSize?: number;
}

export interface Repository<T extends Table.AnyTable> {
  readonly table: T;
  /** Insert a row and return it as stored (defaults and generated ids filled in). */
  readonly insert: (row: Table.Insert<T>) => Effect.Effect<Table.Select<T>, WriteError>;
  /** Insert a row without reading it back. */
  readonly insertVoid: (
    row: Table.Insert<T>,
  ) => Effect.Effect<void, SqlError | EncodeError | ConstraintViolation>;
  /**
   * Update the given columns of the row with this primary key, and return
   * the row. Fails with `Cause.NoSuchElementError` when there is no such row.
   */
  readonly update: (
    row: Update<T>,
  ) => Effect.Effect<Table.Select<T>, WriteError | Cause.NoSuchElementError>;
  /** Like `update`, without reading the row back (and without `Cause.NoSuchElementError`). */
  readonly updateVoid: (
    row: Update<T>,
  ) => Effect.Effect<void, SqlError | EncodeError | ConstraintViolation>;
  /**
   * The row with this primary key. Fails with `Cause.NoSuchElementError`
   * when there is none. Concurrent calls (e.g. in `Effect.all(...,
   * { concurrency: "unbounded" })`) share one `WHERE id IN (...)` query.
   */
  readonly findById: (
    id: Id<T>,
  ) => Effect.Effect<Table.Select<T>, QueryError | Cause.NoSuchElementError>;
  /** The row with this primary key, if any. Batched like `findById`. */
  readonly findByIdOption: (id: Id<T>) => Effect.Effect<Option.Option<Table.Select<T>>, QueryError>;
  /** Delete the row with this primary key; soft delete when configured. */
  readonly delete: (id: Id<T>) => Effect.Effect<void, SqlError | EncodeError | ConstraintViolation>;
  /**
   * The row with this primary key now, then again each time it is written:
   * by this repository, or by any builder write that pins its id (see
   * `SelectQuery.reactive`). Writes inside a transaction show up once it
   * commits.
   */
  readonly reactiveById: (id: Id<T>) => Stream.Stream<Option.Option<Table.Select<T>>, QueryError>;
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/**
 * A repository for `table`, running through `db` (a `Client`, or one of
 * its `db.databases.<name>`).
 */
export const make = <Dbs extends Database.AnyDatabase, T extends Table.AnyTable>(
  db: Client.Builders<Dbs>,
  table: T & Database.Writable<T, Dbs> & SinglePrimaryKey<T>,
  options: Options<T> = {},
): Repository<T> => {
  const metaResult = Table.meta(table);
  const pk = Table.requirePrimaryKey(table, "Repository.make");
  const softDelete: Option.Option<Table.AnyColumn> = Option.fromUndefinedOr(options.softDelete);
  const prefix = options.spanPrefix ?? `${metaResult.sqlName}Repository`;
  // The builders are typed by the table they were given; here the table is
  // generic, so go through `any` once and type the methods instead.
  // SAFETY: `db` is a client whose builders accept `table`; `Repository` types the methods instead.
  const currentDb = db as Client.Builders<any>;
  // SAFETY: `db` is a client whose builders accept `table`; `Repository` types the methods instead.
  const currentTable = table as any;

  const byId = (id: unknown): Predicate<any> => {
    // SAFETY: `id` is a value of the primary key column, as the methods' signatures require.
    const match = eq(pk as any, id as any) as Predicate<any>;
    return Option.match(softDelete, {
      onNone: () => match,
      onSome: (column) => and(match, isNull(column)),
    });
  };

  /** `.one()`'s error for the row with this id, without running the query. */
  const missing = (id: unknown) =>
    new Cause.NoSuchElementError(
      `No row returned by: ${currentDb.select().from(currentTable).where(byId(id)).limit(1).toSQL().sql}`,
    );

  const span =
    (name: string, id?: unknown) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.withSpan(`${prefix}.${name}`, {
          attributes: id === undefined ? {} : { id },
        }),
      );

  const split = (row: MutableRow) => {
    const { [pk.key]: id, ...set } = row;
    return { id, set };
  };

  // Lookups by id go through a resolver, so concurrent ones share a query.
  // It sees soft-deleted rows too; they are dropped here.
  const byIdResolver = Resolver.findById(
    // SAFETY: `db` is a client whose builders accept `table`.
    db as Resolver.Queryable<any>,
    currentTable,
    options.batchSize === undefined ? undefined : { batchSize: options.batchSize },
  );
  const lookup = (id: unknown): Effect.Effect<Option.Option<any>, QueryError> =>
    // SAFETY: `id` is a value of the primary key column, as the methods' signatures require.
    byIdResolver.executeOption(id as never).pipe(
      Effect.map(
        Option.match(softDelete, {
          onNone: () => (row: Option.Option<any>) => row,
          onSome: (column) => Option.filter((row: any) => Option.isNone(row[column.key])),
        }),
      ),
    );
  const findByIdOption = (id: unknown) => lookup(id).pipe(span("findByIdOption", id));
  const findById = (id: unknown) =>
    lookup(id).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(missing(id)),
          onSome: Effect.succeed,
        }),
      ),
      span("findById", id),
    );

  const rowKey = (id: unknown) => `${Table.qualifiedName(table)}:${String(id)}`;

  const repository: Repository<any> = {
    table,
    insert: (row) =>
      currentDb
        .insert(currentTable)
        .values(row)
        .returning()
        .pipe(
          Effect.map((rows) => Array.getUnsafe(rows, 0)),
          span("insert"),
        ),
    insertVoid: (row) =>
      currentDb.insert(currentTable).values(row).asEffect().pipe(span("insertVoid")),
    update: (row) => {
      const { id, set } = split(row);
      // Nothing to change: just read the row, so a missing one still fails.
      if (Array.isReadonlyArrayEmpty(Record.keys(set)))
        return currentDb.select().from(currentTable).where(byId(id)).one().pipe(span("update", id));
      // SAFETY: `set` holds columns of `table`, so the update returns its rows.
      return currentDb
        .update(currentTable)
        .set(set)
        .where(byId(id))
        .returning()
        .pipe(
          Effect.flatMap((rows) =>
            Array.isReadonlyArrayNonEmpty(rows)
              ? Effect.succeed(rows[0])
              : Effect.fail(missing(id)),
          ),
          span("update", id),
        ) as any;
    },
    updateVoid: (row) => {
      const { id, set } = split(row);
      if (Array.isReadonlyArrayEmpty(Record.keys(set))) return Effect.void;
      return currentDb
        .update(currentTable)
        .set(set)
        .where(byId(id))
        .asEffect()
        .pipe(span("updateVoid", id));
    },
    findById,
    findByIdOption,
    delete: (id) =>
      Option.match(softDelete, {
        onNone: () => currentDb.deleteFrom(currentTable).where(byId(id)).asEffect(),
        onSome: (column) =>
          Effect.flatMap(DateTime.now, (now) =>
            currentDb
              .update(currentTable)
              .set({ [column.key]: Option.some(now) })
              .where(byId(id))
              .asEffect(),
          ),
      }).pipe(span("delete", id)),
    reactiveById: (id) =>
      currentDb
        .select()
        .from(currentTable)
        .where(byId(id))
        .limit(1)
        .reactive({ keys: [rowKey(id)] })
        .pipe(Stream.map(Array.head)),
  };
  // SAFETY: every method is built over `table`'s rows, as `Repository<T>` types them.
  return repository as Repository<T>;
};
