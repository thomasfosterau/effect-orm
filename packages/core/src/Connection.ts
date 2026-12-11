/**
 * The connections a query runs on: a primary `effect/sql` client, optional
 * read replicas, and the dialect used to render SQL. Clients (see
 * `Client.ts`) carry one per database, so queries built from a client need
 * nothing from the environment.
 *
 * Reads go to a replica (round robin) unless there are none, the query runs
 * inside a transaction, or the effect asked for primary reads with
 * `Client.readFromPrimary`. Writes always go to the primary.
 *
 * Writes invalidate the connection's `Reactivity` keys (see `invalidate`),
 * so reactive selects (`.reactive()`) re-run when a table they read changes.
 *
 * @internal
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Compiled, Dialect } from "./Dialect.ts";

export interface Connection {
  readonly primary: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
  /** Where writes are announced and reactive selects listen. */
  readonly reactivity: Reactivity.Reactivity;
}

/** `Reactivity` keys: table names, or table names with row ids (`{ users: [1] }`). */
export type Keys = ReadonlyArray<unknown> | Readonly<Record<string, ReadonlyArray<unknown>>>;

/**
 * Announce a write to `keys`. Inside a transaction on this connection's
 * primary, the invalidation waits for the outermost commit and is dropped on
 * rollback (including a rolled-back savepoint); outside one it happens now,
 * or at the end of an enclosing `Reactivity.withBatch`.
 *
 * `afterCommit` does the deferring rather than the `Reactivity` that
 * `withTransaction` puts in the transaction's context, because that one wraps
 * whichever `Reactivity` the caller had, which need not be this connection's.
 */
export const invalidate = (conn: Connection, keys: Keys): Effect.Effect<void> =>
  Effect.flatMap(Effect.serviceOption(conn.primary.transactionService), (tx) =>
    tx._tag === "Some"
      ? conn.primary.afterCommit(Effect.sync(() => conn.reactivity.invalidateUnsafe(keys)))
      : conn.reactivity.invalidate(keys),
  );

export type Access = "read" | "write";

/** When `true`, reads in this effect go to the primary. */
export const ReadFromPrimary = Context.Reference<boolean>("effect-orm/ReadFromPrimary", {
  defaultValue: () => false,
});

const cursors = new WeakMap<Connection, number>();

/** The client a statement should run on. */
export const clientFor = (conn: Connection, access: Access): Effect.Effect<SqlClient.SqlClient> => {
  if (access === "write" || conn.replicas.length === 0) return Effect.succeed(conn.primary);
  return Effect.gen(function* () {
    if (yield* ReadFromPrimary) return conn.primary;
    // Inside a transaction, read what the transaction wrote.
    const tx = yield* Effect.serviceOption(conn.primary.transactionService);
    if (tx._tag === "Some") return conn.primary;
    const i = cursors.get(conn) ?? 0;
    cursors.set(conn, i + 1);
    return conn.replicas[i % conn.replicas.length]!;
  });
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A parameter could not be encoded with its column's schema.
 *
 * A `Schema.TaggedError`, so it can cross RPC, cluster and workflow
 * boundaries and appear in `HttpApi` error schemas. `cause` is the
 * `Schema.SchemaError` when raised locally; across a boundary it arrives as a
 * plain `Error` with the same message.
 */
export class EncodeError extends Schema.TaggedError<EncodeError>("effect-orm/EncodeError")(
  "EncodeError",
  {
    /** The SQL of the statement whose parameter failed to encode. */
    sql: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to encode a parameter for: ${this.sql}\n${causeMessage(this.cause)}`;
  }
}

/**
 * A row returned by the database did not match the selection's schema.
 *
 * A `Schema.TaggedError`, like {@link EncodeError}.
 */
export class DecodeError extends Schema.TaggedError<DecodeError>("effect-orm/DecodeError")(
  "DecodeError",
  {
    /** The SQL of the statement whose result failed to decode. */
    sql: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to decode the result of: ${this.sql}\n${causeMessage(this.cause)}`;
  }
}

const causeMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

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
  access: Access = "write",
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
  access: Access = "write",
): Effect.Effect<ReadonlyArray<A>, QueryError> =>
  Effect.flatMap(executeRaw(conn, operation, compile, access), ({ rows, sql }) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(prepare(rows)).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    ),
  );
