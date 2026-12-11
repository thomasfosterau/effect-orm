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
 * To share a client through your application, declare it as a service with
 * `Client.Service` (see below).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as HttpRouter from "effect/http/HttpRouter";
import { type Connection, ReadFromPrimary, request as requestScope } from "./Connection.ts";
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
  /** @deprecated Use `db.<name>`. */
  readonly databases: { readonly [D in Dbs as D["name"]]: DatabaseClient<D> };
} & { readonly [D in Dbs as D["name"]]: DatabaseClient<D> } & (true extends IsUnion<Dbs>
    ? {}
    : DatabaseClient<Dbs>);

/**
 * Names a database cannot have, because the client already uses them. Its
 * per-database client would be shadowed: `db.select`, `db.sql`, ...
 */
const reservedNames = new Set([
  "select",
  "selectDistinct",
  "insert",
  "update",
  "deleteFrom",
  "databases",
  "database",
  "sql",
  "replicas",
  "dialect",
  "transaction",
]);

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface ConnectOptions<E, R> {
  /** Defaults to the `SqlClient` in the environment. */
  readonly primary?: Effect.Effect<SqlClient.SqlClient, E, R>;
  /** Read replicas. Reads are spread over them, round robin. */
  readonly replicas?: ReadonlyArray<Effect.Effect<SqlClient.SqlClient, E, R>>;
  /** Defaults to the dialect matching the primary's driver. */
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
type ErrorOf<I> = I extends Connect<any, infer O> ? Effect.Error<EffectsOf<O>> : never;
type RequirementsOf<I> =
  I extends Connect<any, infer O>
    ? | Effect.Services<EffectsOf<O>>
      | (O extends { readonly primary: unknown } ? never : SqlClient.SqlClient)
    : SqlClient.SqlClient;

const dialectFor = (driver: string): Dialect => (/pg|postgres/i.test(driver) ? postgres : sqlite);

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
    const owners = new Map<string, Array<DatabaseClient<any>>>();
    for (const input of inputs) {
      const { database, options } = Database.isDatabase(input)
        ? { database: input, options: {} as ConnectOptions<any, any> }
        : input;
      if (clients[database.name]) throw new Error(`Database "${database.name}" is connected twice`);
      if (reservedNames.has(database.name))
        throw new Error(
          `Database "${database.name}" cannot be connected: its name is already a client property`,
        );
      const primary = options.primary ? yield* options.primary : yield* SqlClient.SqlClient;
      const replicas = yield* Effect.all(options.replicas ?? []);
      const conn: Connection = {
        primary,
        replicas,
        dialect: options.dialect ?? dialectFor(primary.driver),
      };
      const client = databaseClient(database, conn);
      clients[database.name] = client;
      for (const t of Object.values(database.tables) as ReadonlyArray<Table.AnyTable>) {
        const name = Table.qualifiedName(t);
        owners.set(name, [...(owners.get(name) ?? []), client]);
      }
    }
    const routed = builders((table) => {
      const name = Table.qualifiedName(table);
      const found = owners.get(name) ?? [];
      if (found.length !== 1) {
        throw new Error(
          found.length === 0
            ? `Table "${name}" is not part of any database of this client`
            : `Table "${name}" is declared in more than one database; use client.<database name>`,
        );
      }
      return connectionOf(found[0]!);
    });
    const single = inputs.length === 1 ? Object.values(clients)[0] : undefined;
    return { ...single, ...routed, ...clients, databases: clients } as any;
  }) as any;

const connectionOf = (client: DatabaseClient<any>): Connection => ({
  primary: client.sql,
  replicas: client.replicas,
  dialect: client.dialect,
});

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
 * `deleteFrom`). Raw SQL through `db.sql` is not tracked, and neither are
 * tables a read only touches in a subquery. Use `.primary()` or
 * `Client.primary` for those.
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
  /** Read replicas. Reads are spread over them, round robin. */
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

type LayersIn<V> =
  V extends DatabaseConfig<any, any>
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
  layer<const C extends LayerConfig<Dbs>>(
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
    if (databases.length === 0) throw new Error(`Client.Service "${id}" declares no databases`);
    const Tag = Context.Service<Self, Client<Dbs[number]>>()(id);
    const sqlOf = (layer: Layer.Layer<SqlClient.SqlClient, any, any>) =>
      Effect.map(Layer.build(layer), (context) => Context.get(context, SqlClient.SqlClient));
    const layer = (config: Record<string, Layer.Any | DatabaseConfig<any, any>>) =>
      Layer.effectContext(
        Effect.gen(function* () {
          const inputs = databases.map((database) => {
            const entry = config[database.name];
            if (entry === undefined)
              throw new Error(
                `Client.Service "${id}": no connection for database "${database.name}"`,
              );
            const options: DatabaseConfig<any, any> = Layer.isLayer(entry)
              ? { primary: entry as Layer.Layer<SqlClient.SqlClient, any, any> }
              : (entry as DatabaseConfig<any, any>);
            return connect(database, {
              primary: sqlOf(options.primary),
              replicas: (options.replicas ?? []).map(sqlOf),
              ...(options.dialect ? { dialect: options.dialect } : {}),
            });
          });
          const client: any = yield* make(...inputs);
          return Context.make(Tag, client).pipe(
            Context.add(SqlClient.SqlClient, client[databases[0]!.name].sql),
          );
        }),
      );
    const layerFromEnv = Layer.effect(Tag, make(...databases) as any);
    return Object.assign(Tag, {
      databases,
      layer,
      layerFromEnv,
      request,
      middleware,
      primary,
    }) as any;
  };
