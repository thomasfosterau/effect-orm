/**
 * Typed clients for declared databases.
 *
 * One database, using the `SqlClient` in the environment:
 *
 *     const db = yield* Client.make(app)
 *     const rows = yield* db.select().from(users).where(eq(users.id, 1))
 *
 * Several databases, each with a primary and optional read replicas:
 *
 *     const db = yield* Client.make(
 *       Client.connect(app, { primary: SqliteClient.make({ filename: "app.db" }),
 *                             replicas: [SqliteClient.make({ filename: "replica.db", readonly: true })] }),
 *       Client.connect(analytics, { primary: SqliteClient.make({ filename: "analytics.db" }) }),
 *     )
 *     yield* db.select().from(users)          // runs on app, on a replica
 *     yield* db.insert(events).values(...)    // runs on analytics' primary
 *     yield* db.app.transaction(...)
 *
 * Every builder routes to the database that declares its table, so tables
 * from different databases cannot be mixed in one query, and a table no
 * database declares is a type error. Reads go to a replica (round robin)
 * except inside a transaction, under `.primary()` / `Client.primary`, or
 * when the current `Client.request` already wrote a table they read; writes
 * go to the primary.
 *
 * Writes through the builders invalidate their tables' `Reactivity` keys, and
 * `.reactive()` on a select re-runs it when they do:
 *
 *     db.select().from(users).reactive()  // Stream of the rows, refreshed on writes
 *
 * The client uses the `Reactivity` service in the environment of
 * `Client.make`. Without one (a `SqlClient` layer usually provides its own
 * privately), it uses one per primary `SqlClient`, shared by every client
 * built over it.
 *
 * To share a client through your application, declare it as a service with
 * `Client.Service` (see below).
 */
import type * as DialectTypes from "./Dialect.ts";
import { DeclarationError } from "./DeclarationError.ts";
import { definedKeys } from "./internal/defined.ts";
import * as Context from "effect/Context";
import * as MutableHashMap from "effect/MutableHashMap";
import * as HashSet from "effect/HashSet";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { cast } from "effect/Function";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  type Batchable,
  BatchStepId,
  type Connection,
  type EncodeError,
  executeBatch,
  executeDecoded,
  executeRaw,
  isBatchable,
  makeReplicaState,
  type QueryError,
  read,
  ReadFromPrimary,
  request as requestScope,
} from "./Connection.ts";

export {
  type Operation,
  type QuerySpan,
  ReplicaRetryAfter,
  SpanNameGenerator,
  spanName,
} from "./Connection.ts";
import * as Database from "./Database.ts";
import {
  type Compiled,
  Compiler,
  type Dialect,
  postgres,
  sqlite,
  type TransactionOptions,
  TransactionOptionsError,
} from "./Dialect.ts";

export type { Batchable } from "./Connection.ts";
export { type TransactionOptions, TransactionOptionsError } from "./Dialect.ts";
import {
  type AnyCodec,
  type AnyExpr,
  count,
  type Expr,
  type ExprTables,
  type OrNullable,
} from "./Expr.ts";
import {
  type CteSource,
  type UniqueCtes,
  DeleteBuilder,
  MergeBuilder,
  type MergeTarget,
  InsertBuilder,
  SelectBuilder,
  type Selection,
  UpdateBuilder,
} from "./Query.ts";
import * as Table from "./Table.ts";
import * as Array from "effect/Array";
import { definedEntries } from "./internal/defined.ts";
import * as Record from "effect/Record";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Query builders routed over the databases `Dbs`. */
export interface Builders<Dbs extends Database.AnyDatabase> {
  /**
   * `select()` returns whole rows (nested by table name once you join),
   * `select({ ... })` returns exactly the fields you ask for.
   */
  select(): SelectBuilder<undefined, Dbs>;
  select<const S extends Selection>(selection: S): SelectBuilder<S, Dbs>;
  selectDistinct(): SelectBuilder<undefined, Dbs>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, Dbs>;
  /**
   * `SELECT DISTINCT ON (...)` (Postgres): the first row of each group of
   * rows equal on `on`, by the query's `orderBy`, which must start with `on`.
   *
   *     db.selectDistinctOn([versions.docId], { id: versions.docId, v: versions.version })
   *       .from(versions).orderBy(versions.docId, desc(versions.version))
   */
  selectDistinctOn<const On extends ReadonlyArray<AnyExpr>>(
    on: On,
  ): SelectBuilder<undefined, Dbs, ExprTables<On[number]> | DialectTypes.PostgresOnly>;
  selectDistinctOn<const On extends ReadonlyArray<AnyExpr>, const S extends Selection>(
    on: On,
    selection: S,
  ): SelectBuilder<S, Dbs, ExprTables<On[number]> | DialectTypes.PostgresOnly>;

  insert<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): InsertBuilder<T>;
  update<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): UpdateBuilder<T>;
  deleteFrom<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): DeleteBuilder<T>;
  /**
   * `MERGE INTO table USING source ON ... WHEN ...` (Postgres 15+): insert,
   * update or delete rows of a Postgres table by how they match a source's.
   *
   *     db.mergeInto(stock)
   *       .using(deliveries, eq(stock.item, deliveries.item))
   *       .whenMatched().update({ qty: add(stock.qty, deliveries.qty) })
   *       .whenNotMatched().insert({ item: deliveries.item, qty: deliveries.qty })
   */
  mergeInto<T extends Table.AnyTable>(
    table: T & Database.Writable<T, Dbs> & MergeTarget<T>,
  ): MergeBuilder<T>;

  /**
   * How many rows of `table` match `where` (all of them without one):
   * `SELECT count(*) FROM table WHERE ...`. As an expression inside another
   * query, `countOf`.
   *
   *     const n = yield* db.count(posts, eq(posts.authorId, 1))
   */
  count<T extends Table.AnyTable>(
    table: T & Database.Routable<T, Dbs>,
    where?: Expr<OrNullable<boolean>, Table.Scope<T>>,
  ): Effect.Effect<number, QueryError>;

  /**
   * Common table expressions: the select names each subquery
   * (`query.as(name)`) in `WITH name AS (...)` and reads it by name, as
   * often as it likes. Later ones may read earlier ones.
   *
   *     const recent = db.select({ id: posts.id }).from(posts).where(gt(posts.at, since)).as("recent")
   *     db.with(recent).select({ title: posts.title }).from(posts).innerJoin(recent, eq(recent.id, posts.id))
   */
  with<const Cs extends ReadonlyArray<CteSource>>(...ctes: Cs & UniqueCtes<Cs>): WithBuilders<Dbs>;
}

/** The builders after `with(...)`: selects. */
export type WithBuilders<Dbs extends Database.AnyDatabase> = Pick<
  Builders<Dbs>,
  "select" | "selectDistinct" | "selectDistinctOn"
>;

/** A client for one database. */
export interface DatabaseClient<D extends Database.AnyDatabase> extends Builders<D> {
  readonly database: D;
  /** The primary's `effect/sql` client, for anything the builders do not cover. */
  readonly sql: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
  /**
   * Run `effect` in a transaction on the primary. Nested calls become
   * savepoints.
   *
   * `options` set the isolation level and access mode (Postgres) or the
   * locking behavior (SQLite) in the transaction's `BEGIN`, with no extra
   * round trip. Only the outermost transaction takes options: passing them
   * to a nested one is a defect (`TransactionOptionsError`), as is an option
   * the database does not support. Code that may run inside a caller's
   * transaction, such as a library's store, checks `inTransaction` first:
   *
   *     db.transaction(body, (yield* db.inTransaction) ? undefined : { isolationLevel: "serializable" })
   *
   *     yield* db.transaction(transfer, { isolationLevel: "serializable" })
   *
   * To retry serialization failures and deadlocks, retry the outermost
   * transaction. Each attempt re-runs the whole effect in a fresh one:
   *
   *     db.transaction(transfer, { isolationLevel: "serializable" }).pipe(
   *       Effect.retry({
   *         while: (e) =>
   *           P.isTagged(e, "SqlError") &&
   *           (P.isTagged(e.reason, "SerializationError") || P.isTagged(e.reason, "DeadlockError")),
   *         times: 5,
   *         schedule: Schedule.exponential("10 millis").pipe(Schedule.jittered),
   *       }),
   *     )
   *
   * Keep side effects that must not repeat out of a retried transaction, or
   * run them with `db.sql.afterCommit`, which runs once the outermost
   * transaction commits and never after a rollback.
   */
  transaction<A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: TransactionOptions,
  ): Effect.Effect<A, E | SqlError, R>;
  /**
   * Whether the current fiber is inside a transaction on this database's
   * primary, so `transaction` would open a savepoint rather than a
   * transaction of its own.
   */
  readonly inTransaction: Effect.Effect<boolean>;
  /**
   * Run queries of this database as one `sql.batch` on the primary and get
   * their results in order. Postgres (`@effect/sql-pg`), libSQL and D1 send
   * the batch in one round trip; on other drivers it runs one statement at a
   * time in a transaction. Either way it is atomic: if one statement fails,
   * none of them take effect. Inside a transaction it joins it.
   *
   *     const [, rows] = yield* db.batch([
   *       db.insert(users).values({ name: "Ada" }),
   *       db.select().from(users),
   *     ])
   *
   * Takes selects (not `.first()` / `.one()`, use `.limit(1)`), inserts,
   * updates, deletes and their `.returning(...)`. Fails with what its
   * queries fail with: a batch with writes can fail with a
   * `DatabaseError.ConstraintViolation`.
   */
  batch<const Q extends ReadonlyArray<Batchable>>(
    queries: Q,
  ): Effect.Effect<
    { -readonly [K in keyof Q]: Effect.Success<Q[K]> },
    QueryError | Effect.Error<Q[number]>,
    Effect.Services<Q[number]>
  >;
  /**
   * Run a raw `sql` statement, for what the builders do not cover, and decode
   * each of its rows with `schema`. The row's keys are the statement's column
   * names, its values what the driver returns:
   *
   *     const rows = yield* db.execute(
   *       sql`SELECT ${posts.id} AS "id" FROM "posts" TABLESAMPLE SYSTEM (10)`,
   *       Schema.Struct({ id: Schema.Int }),
   *     )
   *
   * Without a schema the rows are discarded.
   *
   * effect-orm cannot tell what a raw statement reads or writes, so it always
   * runs on the primary (joining the current transaction), and invalidates no
   * `Reactivity` key: call `Reactivity.invalidate` after a write that
   * reactive queries should see. A constraint it breaks is a `SqlError`, which
   * `DatabaseError.fromSqlError` classifies.
   */
  execute<S extends AnyCodec>(
    statement: Expr<unknown, string>,
    schema: S,
  ): Effect.Effect<ReadonlyArray<S["Type"]>, QueryError>;
  execute(statement: Expr<unknown, string>): Effect.Effect<void, SqlError | EncodeError>;
}

/**
 * A client for a database whose declaration the code doesn't know, such as a
 * library's store over an application's tables. Every `DatabaseClient` is
 * one, and its builders take any table; routing a table that isn't in the
 * database still fails at run time.
 */
export type AnyDatabaseClient = DatabaseClient<
  // `object` admits indexes and other objects; `Table.AnyTable` routes every table.
  Database.Database<string, Database.Objects, any, any>
>;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/**
 * A client for one or more databases. With a single database it is also that
 * database's `DatabaseClient` (`db.sql`, `db.transaction`, ...).
 */
export type Client<Dbs extends Database.AnyDatabase> = Builders<Dbs> & {
  /** @deprecated Use `db.<name>`. */
  readonly databases: { readonly [D in Dbs as D["name"]]: DatabaseClient<D> };
} & { readonly [D in Dbs as D["name"]]: DatabaseClient<D> } & (true extends IsUnion<Dbs>
    ? {}
    : DatabaseClient<Dbs>);

/**
 * Names a database cannot have, because the client already uses them: one
 * would hide the other. Typed by the client, so a new member can't be left out.
 */
const clientMembers: Readonly<globalThis.Record<keyof AnyDatabaseClient | "databases", true>> = {
  select: true,
  selectDistinct: true,
  selectDistinctOn: true,
  insert: true,
  update: true,
  deleteFrom: true,
  mergeInto: true,
  count: true,
  with: true,
  database: true,
  databases: true,
  sql: true,
  replicas: true,
  dialect: true,
  transaction: true,
  inTransaction: true,
  batch: true,
  execute: true,
};
const reservedNames = HashSet.fromIterable<string>(Record.keys(clientMembers));

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface ConnectOptions<E, R> {
  /** Defaults to the `SqlClient` in the environment. */
  readonly primary?: Effect.Effect<SqlClient.SqlClient, E, R>;
  /**
   * Read replicas. Reads are spread over them, round robin; one that fails
   * to connect sits out for `ReplicaRetryAfter`, its read retried elsewhere.
   */
  readonly replicas?: ReadonlyArray<Effect.Effect<SqlClient.SqlClient, E, R>>;
  /**
   * Defaults to the primary's SQL dialect, read from its statement compiler
   * (not from its `driver` name).
   */
  readonly dialect?: Dialect;
}

export interface Connect<D extends Database.AnyDatabase, O extends ConnectOptions<any, any>> {
  readonly _tag: "Connect";
  readonly database: D;
  readonly options: O;
}

/** Say how to reach a database: its primary and read replicas. */
export const connect = <
  D extends Database.AnyDatabase,
  const O extends ConnectOptions<any, any> = {},
>(
  database: D,
  // SAFETY: an omitted options object is the empty options, which `O` defaults to.
  options: O = {} as O,
): Connect<D, O> => ({ _tag: "Connect", database, options });

type Input = Database.AnyDatabase | Connect<Database.AnyDatabase, ConnectOptions<any, any>>;
type DatabaseOf<I> =
  I extends Connect<infer D, any> ? D : I extends Database.AnyDatabase ? I : never;
type EffectsOf<O> =
  | (O extends { readonly primary: infer P } ? P : never)
  | (O extends { readonly replicas: ReadonlyArray<infer P> } ? P : never);
type ErrorOf<I> =
  | UnsupportedDialectError
  | (I extends Connect<any, infer O> ? Effect.Error<EffectsOf<O>> : never);
type RequirementsOf<I> =
  I extends Connect<any, infer O>
    ? | Effect.Services<EffectsOf<O>>
      | (O extends { readonly primary: unknown } ? never : SqlClient.SqlClient)
    : SqlClient.SqlClient;

/** The primary's SQL dialect is one effect-orm has no `Dialect` for yet. */
export class UnsupportedDialectError extends Data.TaggedError("UnsupportedDialectError")<{
  /** The client's `driver`, e.g. "mysql2". */
  readonly driver: string;
}> {
  override get message() {
    return `effect-orm does not support the SQL dialect of driver "${this.driver}" yet; pass \`dialect\` to Client.connect to choose one`;
  }
}

/**
 * The dialect of a client, from its statement compiler. `driver` names the
 * package, not the dialect, so it is not used here.
 */
const dialectOf = (client: SqlClient.SqlClient): Effect.Effect<Dialect, UnsupportedDialectError> =>
  client.onDialectOrElse({
    pg: () => Effect.succeed(postgres),
    sqlite: () => Effect.succeed(sqlite),
    orElse: () => Effect.fail(new UnsupportedDialectError({ driver: client.driver })),
  });

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

const builders = (
  route: (table: Table.AnyTable) => Connection,
  ctes: ReadonlyArray<Table.AnyTable> = [],
): Builders<any> =>
  // SAFETY: each builder is made for the table it is given, routed by `route`; `Builders` types
  // them per table at the call site.
  ({
    select: (selection?: Selection) => new SelectBuilder(route, selection, false, ctes),
    selectDistinct: (selection?: Selection) => new SelectBuilder(route, selection, true, ctes),
    selectDistinctOn: (on: ReadonlyArray<AnyExpr>, selection?: Selection) => {
      if (Array.isReadonlyArrayEmpty(on))
        throw new DeclarationError({ message: "selectDistinctOn needs at least one expression" });
      return new SelectBuilder(
        route,
        selection,
        on.map((anyExpr) => anyExpr.node),
        ctes,
      );
    },
    with: (...more: ReadonlyArray<Table.AnyTable>) => builders(route, [...ctes, ...more]),
    insert: (table: Table.AnyTable) => new InsertBuilder(route(table), table),
    update: (table: Table.AnyTable) => new UpdateBuilder(route(table), table),
    deleteFrom: (table: Table.AnyTable) => new DeleteBuilder(route(table), table),
    mergeInto: (table: Table.AnyTable) => new MergeBuilder(route(table), table),
    count: (table: Table.AnyTable, where?: AnyExpr) => {
      // SAFETY: the count query reads `table`, which `Builders["count"]` checked; its one row is `{
      // n }`.
      const query = new SelectBuilder(route, { n: count() }, false, ctes).from(table as any) as any;
      return Effect.map(
        (where === undefined ? query : query.where(where)).asEffect(),
        (rows: ReadonlyArray<{ n: number }>) => rows[0]?.n ?? 0,
      );
    },
  }) as any;

/** Fallback `Reactivity` services, one per primary, for clients built without one. */
const fallbackReactivity = new WeakMap<SqlClient.SqlClient, Reactivity.Reactivity>();

const reactivityFor = (primary: SqlClient.SqlClient): Effect.Effect<Reactivity.Reactivity> =>
  Effect.flatMap(Effect.serviceOption(Reactivity.Reactivity), (found) => {
    if (Option.isSome(found)) return Effect.succeed(found.value);
    const cached = fallbackReactivity.get(primary);
    if (cached) return Effect.succeed(cached);
    return Effect.tap(Reactivity.make, (reactivity) =>
      Effect.sync(() => fallbackReactivity.set(primary, reactivity)),
    );
  });

const databaseClient = (database: Database.AnyDatabase, conn: Connection): DatabaseClient<any> => {
  const names = HashSet.fromIterable(
    // SAFETY: a database's tables are tables.
    (Record.values(database.tables) as ReadonlyArray<Table.AnyTable>).map((value) =>
      Table.qualifiedName(value),
    ),
  );
  // SAFETY: the object implements every member of `DatabaseClient`; its builders are typed per table at the call site.
  return cast<object, DatabaseClient<any>>({
    ...builders((table) => {
      const reads = Table.meta(table).reads;
      if (reads !== undefined) {
        const missing = reads.find((name) => !HashSet.has(names, name));
        if (missing !== undefined)
          throw new DeclarationError({
            message: `Subquery "${Table.meta(table).name}" reads "${missing}", which is not part of database "${database.name}"`,
          });
        return conn;
      }
      const name = Table.qualifiedName(table);
      if (!HashSet.has(names, name))
        throw new DeclarationError({
          message: `Table "${name}" is not part of database "${database.name}"`,
        });
      return conn;
    }),
    database,
    sql: conn.primary,
    replicas: conn.replicas,
    dialect: conn.dialect,
    transaction: (effect: Effect.Effect<any, any, any>, options?: TransactionOptions) =>
      transaction(conn, effect, options),
    inTransaction: Effect.map(Effect.serviceOption(conn.primary.transactionService), Option.isSome),
    execute: (statement: Expr<unknown, string>, schema?: AnyCodec) =>
      execute(conn, statement, schema),
    batch: (queries: ReadonlyArray<Batchable>) =>
      Effect.suspend(() => {
        const bad = queries.find((query) => !isBatchable(query));
        if (bad !== undefined)
          return Effect.die(
            new DeclarationError({
              message:
                "db.batch takes selects, inserts, updates, deletes and their returning(); not .first(), .one() or other effects",
            }),
          );
        return Effect.flatMap(
          Effect.forEach(queries, (query) => query[BatchStepId](), { concurrency: 1 }),
          (steps) => executeBatch(conn, steps),
        );
      }),
  });
};

/** A raw statement may read or write anything, so it runs where both are right. */
const anything = read([], true);

const execute = (
  conn: Connection,
  statement: Expr<unknown, string>,
  schema?: AnyCodec,
): Effect.Effect<ReadonlyArray<unknown> | void, QueryError> => {
  const target = { operation: "EXECUTE" } as const;
  const compile = (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect);
    return compiler.done(compiler.node(statement.node));
  };
  return schema === undefined
    ? Effect.asVoid(executeRaw(conn, target, compile, anything))
    : executeDecoded(conn, target, compile, (rows) => rows, schema, anything);
};

const hasOptions = (options?: TransactionOptions): options is TransactionOptions =>
  options !== undefined && Array.isArrayNonEmpty(definedEntries(options));

const transaction = <A, E, R>(
  conn: Connection,
  effect: Effect.Effect<A, E, R>,
  options?: TransactionOptions,
): Effect.Effect<A, E | SqlError, R> => {
  if (!hasOptions(options)) return conn.primary.withTransaction(effect);
  return Effect.gen(function* () {
    const outer = yield* Effect.serviceOption(conn.primary.transactionService);
    if (Option.isSome(outer))
      return yield* Effect.die(
        new TransactionOptionsError(
          "Transaction options apply only to the outermost transaction, and this one is nested",
        ),
      );
    // An option the dialect can't express throws: a defect in the caller.
    const begin = yield* Effect.sync(() => conn.dialect.beginTransaction(options));
    // Inside, transactions on other clients start with their own BEGIN.
    const tx = conn.primary.withTransaction(
      Effect.provideService(effect, SqlClient.BeginTransaction, undefined),
    );
    return yield* Option.match(begin, {
      onNone: () => tx,
      onSome: (sql) => Effect.provideService(tx, SqlClient.BeginTransaction, sql),
    });
  });
};

/**
 * The connection a table's queries run on: the one database of the client
 * that declares it. A table no database (or more than one) declares is a
 * defect in the caller, thrown when the query is built.
 */
const ownersOf = (
  owners: MutableHashMap.MutableHashMap<string, globalThis.Array<Connection>>,
  name: string,
): ReadonlyArray<Connection> => Option.getOrElse(MutableHashMap.get(owners, name), () => []);

const routeTo =
  (
    owners: MutableHashMap.MutableHashMap<string, globalThis.Array<Connection>>,
    connections: ReadonlyArray<Connection>,
  ) =>
  (table: Table.AnyTable): Connection => {
    // A subquery runs on the database that has the tables it reads.
    const reads = Table.meta(table).reads;
    if (reads !== undefined && Array.isReadonlyArrayNonEmpty(reads)) {
      const shared = reads
        .map((name) => ownersOf(owners, name))
        .reduce((acc, conns) => acc.filter((conn) => conns.includes(conn)));
      if (shared.length !== 1) {
        throw new DeclarationError({
          message: Array.isReadonlyArrayEmpty(shared)
            ? `Subquery "${Table.meta(table).name}" reads tables that no one database of this client has`
            : `Subquery "${Table.meta(table).name}" reads tables declared in more than one database; use client.<database name>`,
        });
      }
      return Array.getUnsafe(shared, 0);
    }
    const name = Table.qualifiedName(table);
    // A table-valued function (`json_each`, `generate_series`...) belongs
    // to no database: with only one, it runs there.
    if (Table.meta(table).source !== undefined && connections.length === 1) {
      return Array.getUnsafe(connections, 0);
    }
    const found = ownersOf(owners, name);
    if (found.length !== 1) {
      throw new DeclarationError({
        message: Array.isReadonlyArrayEmpty(found)
          ? `Table "${name}" is not part of any database of this client`
          : `Table "${name}" is declared in more than one database; use client.<database name>`,
      });
    }
    return Array.getUnsafe(found, 0);
  };

/** A client built from a declaration it can't connect: a defect in the caller. */
export class ClientConfigError extends Schema.TaggedError<ClientConfigError>(
  "effect-orm/ClientConfigError",
)("ClientConfigError", { message: Schema.String }) {}

/** Build a client from database declarations and how to connect to them. */
export const make = <const I extends ReadonlyArray<Input>>(
  ...inputs: I
): Effect.Effect<Client<DatabaseOf<I[number]>>, ErrorOf<I[number]>, RequirementsOf<I[number]>> =>
  // SAFETY: the client is built from the inputs' databases and connections; the error and
  // requirement types are the connections' own.
  Effect.gen(function* () {
    const clients: globalThis.Record<string, DatabaseClient<any>> = {};
    const owners = MutableHashMap.empty<string, globalThis.Array<Connection>>();
    yield* Effect.forEach(
      inputs,
      Effect.fnUntraced(function* (input) {
        // SAFETY: a bare database connects with no options.
        const { database, options } = Database.isDatabase(input)
          ? { database: input, options: {} as ConnectOptions<any, any> }
          : input;
        if (clients[database.name])
          return yield* Effect.die(
            new ClientConfigError({ message: `Database "${database.name}" is connected twice` }),
          );
        if (HashSet.has(reservedNames, database.name))
          return yield* Effect.die(
            new ClientConfigError({
              message: `Database "${database.name}" cannot be connected: its name is already a client property`,
            }),
          );
        const primary = options.primary ? yield* options.primary : yield* SqlClient.SqlClient;
        const replicas = yield* Effect.all(options.replicas ?? [], { concurrency: 1 });
        const dialect = options.dialect ?? (yield* dialectOf(primary));
        const conn: Connection = {
          primary,
          replicas,
          dialect,
          database: database.name,
          reactivity: yield* reactivityFor(primary),
          replicaState: makeReplicaState(replicas.length),
        };
        const client = databaseClient(database, conn);
        clients[database.name] = client;
        // SAFETY: a database's tables are tables.
        Array.forEach(Record.values(database.tables) as ReadonlyArray<Table.AnyTable>, (value) => {
          const name = Table.qualifiedName(value);
          MutableHashMap.set(owners, name, [...ownersOf(owners, name), conn]);
        });
      }),
      { concurrency: 1, discard: true },
    );

    const connections = Array.dedupe([...MutableHashMap.values(owners)].flat());
    const routed = builders(routeTo(owners, connections));
    const single = inputs.length === 1 ? Record.values(clients)[0] : undefined;
    // SAFETY: the client has the routed builders, every database's client by name, and the only
    // database's own members when there is one, as `Client` states.
    return { ...single, ...routed, ...clients, databases: clients } as any;
  }) as any;

// ---------------------------------------------------------------------------
// Read your writes
// ---------------------------------------------------------------------------

/**
 * Run `effect` as one request. Reads go to replicas, but once the request
 * writes a table, its later reads of that table go to the primary, so it
 * always sees its own writes. Other tables keep reading from replicas.
 * Fibers it forks share the request; inside a request already, `effect`
 * joins it.
 *
 * Writes are tracked per table, from the builders (`insert`, `update`,
 * `deleteFrom`, and `db.batch`). Raw SQL through `db.sql` is not tracked:
 * use `.primary()` or `Client.primary` for that.
 *
 * Outside a request, writes are not tracked and reads go to replicas.
 * In an HTTP server, add `Client.middleware` to make every request one.
 */
export const request: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> =
  requestScope;

/**
 * Global `HttpRouter` middleware that runs every HTTP request as a
 * `Client.request`, for automatic read-your-writes:
 *
 *     const App = Layer.mergeAll(Routes, Client.middleware)
 */
export const middleware: Layer.Layer<never, never, HttpRouter.HttpRouter> = HttpRouter.middleware(
  (httpEffect) => requestScope(httpEffect),
  { global: true },
);

/** Run `effect` with every read going to the primary. */
export const primary = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, ReadFromPrimary, true);

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** How `Db.layer` reaches one database. */
export interface DatabaseConfig<E = never, R = never> {
  /** A layer that provides the primary's `SqlClient`, e.g. `PgClient.layer(...)`. */
  readonly primary: Layer.Layer<SqlClient.SqlClient, E, R>;
  /**
   * Read replicas. Reads are spread over them, round robin; one that fails
   * to connect sits out for `ReplicaRetryAfter`, its read retried elsewhere.
   */
  readonly replicas?: ReadonlyArray<Layer.Layer<SqlClient.SqlClient, E, R>>;
  /** Defaults to the dialect matching the primary's driver. */
  readonly dialect?: Dialect;
}

/**
 * `Db.layer`'s argument: for every declared database, the layer of its
 * primary, or a `DatabaseConfig` with replicas.
 */
export type LayerConfig<Dbs extends Database.AnyDatabase> = {
  readonly [D in Dbs as D["name"]]:
    | Layer.Layer<SqlClient.SqlClient, any, any>
    | DatabaseConfig<any, any>;
};

type SqlClientVariance = Layer.Variance<SqlClient.SqlClient, never, never>;
/**
 * A layer that provides a `SqlClient`. `Layer<SqlClient, any, any>` would be
 * the contextual type of a generic `PgClient.layer({ url })` written in place,
 * and infer its requirements as `any`; plain `any` members give it nothing to infer.
 */
type SqlClientLayer = {
  readonly [Id in keyof SqlClientVariance]: {
    readonly _ROut: SqlClientVariance[Id]["_ROut"];
    readonly _E: any;
    readonly _RIn: any;
  };
};
interface ReplicatedEntry {
  readonly primary: SqlClientLayer;
  readonly replicas?: ReadonlyArray<SqlClientLayer>;
  readonly dialect?: Dialect;
}
/** `LayerConfig`, as `Db.layer` infers its argument from it. */
type ConfigInput<Dbs extends Database.AnyDatabase> = {
  readonly [D in Dbs as D["name"]]: SqlClientLayer | ReplicatedEntry;
};

type LayersIn<V> = V extends ReplicatedEntry
  ? | V["primary"]
    | (V extends { readonly replicas: ReadonlyArray<infer L extends Layer.Any> } ? L : never)
  : V extends Layer.Any
    ? V
    : never;
type ConfigLayers<C> = { [K in keyof C]: LayersIn<C[K]> }[keyof C];

/** The static side of a class made with `Client.Service`. */
export interface ServiceClass<
  Self,
  Id extends string,
  Dbs extends Database.AnyDatabase,
> extends Context.ServiceClass<Self, Id, Client<Dbs>> {
  /** The declared databases, in order. The first one is the default. */
  readonly databases: ReadonlyArray<Dbs>;
  /**
   * Connect every declared database from layers, keyed by database name.
   *
   * The layer also provides `SqlClient.SqlClient`: the default (first)
   * database's primary, the same client the builders use for it. So
   * `sql.withTransaction(...)` from the environment covers builder queries
   * on that database. A transaction on any other `SqlClient` (another
   * database's, or one you built yourself) does not; use `db.<name>.transaction`.
   */
  layer<const C extends ConfigInput<Dbs>>(
    config: C & { readonly [K in Exclude<keyof C, Dbs["name"]>]: never },
  ): Layer.Layer<
    Self | SqlClient.SqlClient,
    Layer.Error<ConfigLayers<C>>,
    Layer.Services<ConfigLayers<C>>
  >;
  /**
   * Connect every declared database to the `SqlClient` already in the
   * environment, with no replicas. Builders and that `SqlClient` share
   * transactions.
   */
  readonly layerFromEnv: Layer.Layer<Self, never, SqlClient.SqlClient>;
  /** `Client.request`: run `effect` as one request, for read-your-writes. */
  readonly request: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** `Client.middleware`: run every HTTP request as a `Client.request`. */
  readonly middleware: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  /** `Client.primary`: run `effect` with every read going to the primary. */
  readonly primary: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

const sqlOf = (layer: Layer.Layer<SqlClient.SqlClient, any, any>) =>
  Effect.map(Layer.build(layer), (context) => Context.get(context, SqlClient.SqlClient));

/**
 * Declare a client service over one or more databases:
 *
 *     class Db extends Client.Service<Db>()("app/Db", [app, analytics]) {}
 *
 *     const DbLive = Db.layer({
 *       app: { primary: PgClient.layer(primaryUrl), replicas: [PgClient.layer(replicaUrl)] },
 *       analytics: PgClient.layer(analyticsUrl),
 *     })
 *
 *     const program = Effect.gen(function* () {
 *       const db = yield* Db
 *       yield* db.select().from(users)
 *       yield* db.app.transaction(effect)
 *     })
 *
 * `Db.layer` also provides `SqlClient.SqlClient` for the first (default)
 * database, so code written against `effect/sql` and the builders run on
 * the same client and share its transactions.
 */
export const Service =
  <Self>() =>
  <const Id extends string, const Dbs extends ReadonlyArray<Database.AnyDatabase>>(
    id: Id,
    databases: Dbs,
  ): ServiceClass<Self, Id, Dbs[number]> => {
    if (Array.isReadonlyArrayEmpty(databases))
      throw new DeclarationError({ message: `Client.Service "${id}" declares no databases` });
    const Tag = Context.Service<Self, Client<Dbs[number]>>()(id);
    const layer = (config: globalThis.Record<string, Layer.Any | DatabaseConfig<any, any>>) =>
      Layer.effectContext(
        Effect.gen(function* () {
          const inputs = yield* Effect.forEach(
            databases,
            (database) => {
              const entry = config[database.name];
              if (entry === undefined)
                return Effect.die(
                  new ClientConfigError({
                    message: `Client.Service "${id}": no connection for database "${database.name}"`,
                  }),
                );
              // SAFETY: a layer entry is the database's primary; anything else is its full
              // configuration.
              const options: DatabaseConfig<any, any> = Layer.isLayer(entry)
                ? { primary: entry as Layer.Layer<SqlClient.SqlClient, any, any> }
                : (entry as DatabaseConfig<any, any>);
              return Effect.succeed(
                connect(database, {
                  primary: sqlOf(options.primary),
                  replicas: (options.replicas ?? []).map(sqlOf),
                  ...definedKeys({ dialect: options.dialect ? options.dialect : undefined }),
                }),
              );
            },
            { concurrency: 1 },
          );
          const client: any = yield* make(...inputs);

          return Context.make(Tag, client).pipe(
            Context.add(SqlClient.SqlClient, client[Array.getUnsafe(databases, 0).name].sql),
          );
        }),
      );
    // SAFETY: `make` over the declared databases builds the client `Tag` holds, from the
    // `SqlClient` in the environment.
    const layerFromEnv = Layer.effect(Tag, make(...databases) as any);
    // SAFETY: the service tag carries the layers and helpers `ServiceClass` declares.
    return Object.assign(Tag, {
      databases,
      layer,
      layerFromEnv,
      request,
      middleware,
      primary,
    }) as any;
  };
