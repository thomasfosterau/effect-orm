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
 * @internal
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { type Compiled, type Dialect, splitSlots } from "./Dialect.ts";

export interface Connection {
  readonly primary: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
}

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

/**
 * Encode a compiled statement's parameters and build the `effect/sql`
 * fragment that runs it: literal text, encoded parameters (the driver numbers
 * the placeholders) and embedded fragments as they are.
 */
export const toFragment = (compiled: Compiled): Effect.Effect<Statement.Fragment, EncodeError> =>
  Effect.map(
    Effect.forEach(
      splitSlots<Effect.Effect<ReadonlyArray<Statement.Segment>, Schema.SchemaError>>(
        compiled,
        (text) => Effect.succeed([Statement.literal(text)]),
        (slot) =>
          slot._tag === "Param"
            ? Effect.map(Schema.encodeUnknownEffect(slot.encoder)(slot.value), (v) => [
                Statement.parameter(v),
              ])
            : Effect.succeed(slot.fragment.segments),
      ),
      (segments) => segments,
    ),
    (parts) => Statement.fragment(parts.flat()),
  ).pipe(Effect.mapError((cause) => new EncodeError({ cause, sql: compiled.sql })));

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
    const fragment = yield* toFragment(compiled);
    const sql = yield* clientFor(conn, access);
    const rows = yield* sql<Record<string, unknown>>`${fragment}`.withoutTransform;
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
