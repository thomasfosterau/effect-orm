/**
 * The connection a query runs on: an `effect/sql` client plus the dialect
 * used to render SQL. Clients (see `Client.ts`) carry one, so queries built
 * from a client need nothing from the environment.
 *
 * @internal
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Compiled, Dialect } from "./Dialect.ts";

export interface Connection {
  readonly sql: SqlClient.SqlClient;
  readonly dialect: Dialect;
}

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
): Effect.Effect<{ readonly rows: RawRows; readonly sql: string }, SqlError | EncodeError> =>
  Effect.gen(function* () {
    const compiled = compile(conn.dialect);
    yield* Effect.annotateCurrentSpan({
      "db.query.text": compiled.sql,
      "db.system.name": conn.dialect.name,
    });
    const params = yield* encodeParams(compiled);
    const rows = yield* conn.sql.unsafe<Record<string, unknown>>(compiled.sql, params)
      .withoutTransform;
    return { rows, sql: compiled.sql };
  }).pipe(Effect.withSpan(`effect-orm.${operation}`));

/** Run a statement and decode its rows with `schema`. */
export const executeDecoded = <A>(
  conn: Connection,
  operation: string,
  compile: (dialect: Dialect) => Compiled,
  prepare: (rows: RawRows) => ReadonlyArray<unknown>,
  schema: Schema.Codec<A, any, never, never>,
): Effect.Effect<ReadonlyArray<A>, QueryError> =>
  Effect.flatMap(executeRaw(conn, operation, compile), ({ rows, sql }) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(prepare(rows)).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    ),
  );
