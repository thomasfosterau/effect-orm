/**
 * The connections a query runs on: a primary `effect/sql` client, optional
 * read replicas, and the dialect used to render SQL. Clients (see
 * `Client.ts`) carry one per database, so queries built from a client need
 * nothing from the environment.
 *
 * Reads go to a replica (round robin) unless there are none, the query asked
 * for the primary (`.primary()`, `Client.primary`), it runs inside a
 * transaction, or the current request (`Client.request`) already wrote one
 * of the tables it reads. Writes always go to the primary.
 *
 * @internal
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Compiled, Dialect } from "./Dialect.ts";

export interface Connection {
  readonly primary: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
}

/**
 * What a statement does: read some tables (and may be forced to the
 * primary), or write one table.
 */
export type Access =
  | {
      readonly _tag: "read";
      /** SQL names of the tables it reads, views resolved to their tables. */
      readonly tables: ReadonlyArray<string>;
      /** Set by `.primary()`. */
      readonly primary: boolean;
    }
  | { readonly _tag: "write"; readonly table: string };

export const read = (tables: ReadonlyArray<string>, primary = false): Access => ({
  _tag: "read",
  tables,
  primary,
});
export const write = (table: string): Access => ({ _tag: "write", table });

/** When `true`, reads in this effect go to the primary. */
export const ReadFromPrimary = Context.Reference<boolean>("effect-orm/ReadFromPrimary", {
  defaultValue: () => false,
});

/**
 * The tables the current request wrote, per database (keyed by its primary).
 * `undefined` outside a request, where writes are not tracked.
 */
export const RequestWrites = Context.Reference<Map<SqlClient.SqlClient, Set<string>> | undefined>(
  "effect-orm/RequestWrites",
  { defaultValue: () => undefined },
);

/**
 * Run `effect` as one request: once it writes a table, its later reads of
 * that table go to the primary. Fibers it forks share the request. Inside
 * a request already, `effect` joins it.
 */
export const request = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const writes = yield* RequestWrites;
    return yield* writes ? effect : Effect.provideService(effect, RequestWrites, new Map());
  });

const cursors = new WeakMap<Connection, number>();

/** The client a statement should run on. */
export const clientFor = (conn: Connection, access: Access): Effect.Effect<SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const writes = yield* RequestWrites;
    if (access._tag === "write") {
      if (writes) {
        // Inside a transaction, count the write once it commits, so a
        // rolled-back write leaves later reads on the replicas. Outside one,
        // afterCommit runs at once.
        const table = access.table;
        yield* conn.primary.afterCommit(
          Effect.sync(() => {
            const tables = writes.get(conn.primary) ?? new Set<string>();
            tables.add(table);
            writes.set(conn.primary, tables);
          }),
        );
      }
      return conn.primary;
    }
    if (conn.replicas.length === 0 || access.primary || (yield* ReadFromPrimary)) {
      return conn.primary;
    }
    // Inside a transaction, read what the transaction wrote.
    const tx = yield* Effect.serviceOption(conn.primary.transactionService);
    if (tx._tag === "Some") return conn.primary;
    // Read your writes: this request wrote one of the tables.
    const written = writes?.get(conn.primary);
    if (written && access.tables.some((t) => written.has(t))) return conn.primary;
    const i = cursors.get(conn) ?? 0;
    cursors.set(conn, i + 1);
    return conn.replicas[i % conn.replicas.length]!;
  });

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A parameter could not be encoded with its column's schema. */
export class EncodeError extends Data.TaggedError("EncodeError")<{
  readonly cause: Schema.SchemaError;
  readonly sql: string;
}> {
  override get message() {
    return `Failed to encode a parameter for: ${this.sql}\n${this.cause.message}`;
  }
}

/** A row returned by the database did not match the selection's schema. */
export class DecodeError extends Data.TaggedError("DecodeError")<{
  readonly cause: Schema.SchemaError;
  readonly sql: string;
}> {
  override get message() {
    return `Failed to decode the result of: ${this.sql}\n${this.cause.message}`;
  }
}

/** `.one()` found no row. */
export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly sql: string;
}> {}

export type QueryError = SqlError | EncodeError | DecodeError;

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

type RawRows = ReadonlyArray<Record<string, unknown>>;

const encodeParams = (compiled: Compiled) =>
  Effect.forEach(compiled.params, (p) => Schema.encodeUnknownEffect(p.encoder)(p.value)).pipe(
    Effect.mapError((cause) => new EncodeError({ cause, sql: compiled.sql })),
  );

/** Encode parameters and run a compiled statement, returning raw driver rows. */
export const executeRaw = (
  conn: Connection,
  operation: string,
  compile: (dialect: Dialect) => Compiled,
  access: Access,
): Effect.Effect<{ readonly rows: RawRows; readonly sql: string }, SqlError | EncodeError> =>
  Effect.gen(function* () {
    const compiled = compile(conn.dialect);
    yield* Effect.annotateCurrentSpan({
      "db.query.text": compiled.sql,
      "db.system.name": conn.dialect.name,
    });
    const params = yield* encodeParams(compiled);
    const sql = yield* clientFor(conn, access);
    const rows = yield* sql.unsafe<Record<string, unknown>>(compiled.sql, params).withoutTransform;
    return { rows, sql: compiled.sql };
  }).pipe(Effect.withSpan(`effect-orm.${operation}`));

/** Run a statement and decode its rows with `schema`. */
export const executeDecoded = <A>(
  conn: Connection,
  operation: string,
  compile: (dialect: Dialect) => Compiled,
  prepare: (rows: RawRows) => ReadonlyArray<unknown>,
  schema: Schema.Codec<A, any, never, never>,
  access: Access,
): Effect.Effect<ReadonlyArray<A>, QueryError> =>
  Effect.flatMap(executeRaw(conn, operation, compile, access), ({ rows, sql }) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(prepare(rows)).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    ),
  );
