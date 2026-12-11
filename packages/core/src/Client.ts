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
 *     yield* db.databases.app.transaction(...)
 *
 * Every builder routes to the database that declares its table, so tables
 * from different databases cannot be mixed in one query, and a table no
 * database declares is a type error. Reads go to a replica (round robin)
 * except inside a transaction or under `Client.readFromPrimary`; writes go
 * to the primary.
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
 * To share a client through your application, wrap it in a service:
 *
 *     class Db extends Context.Service<Db, Client.Client<typeof app>>()("app/Db") {
 *       static readonly layer = Layer.effect(Db, Client.make(app))
 *     }
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Connection, ReadFromPrimary } from "./Connection.ts";
import * as Database from "./Database.ts";
import { type Dialect, postgres, sqlite } from "./Dialect.ts";
import {
  DeleteBuilder,
  InsertBuilder,
  SelectBuilder,
  type Selection,
  UpdateBuilder,
} from "./Query.ts";
import * as Table from "./Table.ts";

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

  insert<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): InsertBuilder<T>;
  update<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): UpdateBuilder<T>;
  deleteFrom<T extends Table.AnyTable>(table: T & Database.Writable<T, Dbs>): DeleteBuilder<T>;
}

/** A client for one database. */
export interface DatabaseClient<D extends Database.AnyDatabase> extends Builders<D> {
  readonly database: D;
  /** The primary's `effect/sql` client, for anything the builders do not cover. */
  readonly sql: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
  /** Run `effect` in a transaction on the primary. Nested calls become savepoints. */
  transaction<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R>;
}

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/**
 * A client for one or more databases. With a single database it is also that
 * database's `DatabaseClient` (`db.sql`, `db.transaction`, ...).
 */
export type Client<Dbs extends Database.AnyDatabase> = Builders<Dbs> & {
  readonly databases: { readonly [D in Dbs as D["name"]]: DatabaseClient<D> };
} & (true extends IsUnion<Dbs> ? {} : DatabaseClient<Dbs>);

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface ConnectOptions<E, R> {
  /** Defaults to the `SqlClient` in the environment. */
  readonly primary?: Effect.Effect<SqlClient.SqlClient, E, R>;
  /** Read replicas. Reads are spread over them, round robin. */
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

const builders = (route: (table: Table.AnyTable) => Connection): Builders<any> =>
  ({
    select: (selection?: Selection) => new SelectBuilder(route, selection, false),
    selectDistinct: (selection?: Selection) => new SelectBuilder(route, selection, true),
    insert: (table: Table.AnyTable) => new InsertBuilder(route(table), table),
    update: (table: Table.AnyTable) => new UpdateBuilder(route(table), table),
    deleteFrom: (table: Table.AnyTable) => new DeleteBuilder(route(table), table),
  }) as any;

/** Fallback `Reactivity` services, one per primary, for clients built without one. */
const fallbackReactivity = new WeakMap<SqlClient.SqlClient, Reactivity.Reactivity>();

const reactivityFor = (primary: SqlClient.SqlClient): Effect.Effect<Reactivity.Reactivity> =>
  Effect.flatMap(Effect.serviceOption(Reactivity.Reactivity), (found) => {
    if (found._tag === "Some") return Effect.succeed(found.value);
    const cached = fallbackReactivity.get(primary);
    if (cached) return Effect.succeed(cached);
    return Effect.tap(Reactivity.make, (r) =>
      Effect.sync(() => fallbackReactivity.set(primary, r)),
    );
  });

const databaseClient = (database: Database.AnyDatabase, conn: Connection): DatabaseClient<any> => {
  const names = new Set(
    (Object.values(database.tables) as ReadonlyArray<Table.AnyTable>).map((t) =>
      Table.qualifiedName(t),
    ),
  );
  return {
    ...builders((table) => {
      const name = Table.qualifiedName(table);
      if (!names.has(name))
        throw new Error(`Table "${name}" is not part of database "${database.name}"`);
      return conn;
    }),
    database,
    sql: conn.primary,
    replicas: conn.replicas,
    dialect: conn.dialect,
    transaction: conn.primary.withTransaction,
  } as DatabaseClient<any>;
};

/** Build a client from database declarations and how to connect to them. */
export const make = <const I extends ReadonlyArray<Input>>(
  ...inputs: I
): Effect.Effect<Client<DatabaseOf<I[number]>>, ErrorOf<I[number]>, RequirementsOf<I[number]>> =>
  Effect.gen(function* () {
    const clients: Record<string, DatabaseClient<any>> = {};
    const owners = new Map<string, Array<Connection>>();
    for (const input of inputs) {
      const { database, options } = Database.isDatabase(input)
        ? { database: input, options: {} as ConnectOptions<any, any> }
        : input;
      if (clients[database.name]) throw new Error(`Database "${database.name}" is connected twice`);
      const primary = options.primary ? yield* options.primary : yield* SqlClient.SqlClient;
      const replicas = yield* Effect.all(options.replicas ?? []);
      const dialect = options.dialect ?? (yield* dialectOf(primary));
      const conn: Connection = {
        primary,
        replicas,
        dialect,
        reactivity: yield* reactivityFor(primary),
      };
      const client = databaseClient(database, conn);
      clients[database.name] = client;
      for (const t of Object.values(database.tables) as ReadonlyArray<Table.AnyTable>) {
        const name = Table.qualifiedName(t);
        owners.set(name, [...(owners.get(name) ?? []), conn]);
      }
    }
    const routed = builders((table) => {
      const name = Table.qualifiedName(table);
      const found = owners.get(name) ?? [];
      if (found.length !== 1) {
        throw new Error(
          found.length === 0
            ? `Table "${name}" is not part of any database of this client`
            : `Table "${name}" is declared in more than one database; use client.databases.<name>`,
        );
      }
      return found[0]!;
    });
    const single = inputs.length === 1 ? Object.values(clients)[0] : undefined;
    return { ...single, ...routed, databases: clients } as any;
  }) as any;

/** Run `effect` with every read going to the primary (read-your-writes). */
export const readFromPrimary = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, ReadFromPrimary, true);
