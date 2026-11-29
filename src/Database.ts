/**
 * The `Database` service and query execution.
 *
 * `Database` sits on top of Effect's own `SqlClient`, so any `effect/sql`
 * driver (SQLite, Postgres, MySQL, D1, ...) provides the connection, pooling,
 * transactions and tracing. This module adds the dialect used to render SQL,
 * typed encode/decode errors, and the bridge from compiled queries to the
 * driver.
 */
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { type Compiled, type Dialect, sqlite } from "./Dialect.ts"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A parameter could not be encoded with its column's schema. */
export class EncodeError extends Data.TaggedError("EncodeError")<{
  readonly cause: Schema.SchemaError
  readonly sql: string
}> {
  override get message() {
    return `Failed to encode a parameter for: ${this.sql}\n${this.cause.message}`
  }
}

/** A row returned by the database did not match the selection's schema. */
export class DecodeError extends Data.TaggedError("DecodeError")<{
  readonly cause: Schema.SchemaError
  readonly sql: string
}> {
  override get message() {
    return `Failed to decode the result of: ${this.sql}\n${this.cause.message}`
  }
}

/** `.one()` found no row. */
export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly sql: string
}> {}

export type QueryError = SqlError | EncodeError | DecodeError

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class Database extends Context.Service<Database, {
  readonly client: SqlClient.SqlClient
  readonly dialect: Dialect
}>()("effect-orm/Database") {}

/** Build the `Database` service from whichever `SqlClient` is in context. */
export const layer = (options?: { readonly dialect?: Dialect }): Layer.Layer<Database, never, SqlClient.SqlClient> =>
  Layer.effect(
    Database,
    Effect.gen(function*() {
      const client = yield* SqlClient.SqlClient
      return { client, dialect: options?.dialect ?? sqlite }
    })
  )

/** Run `effect` in a transaction (nested calls become savepoints). */
export const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R | Database> =>
  Effect.gen(function*() {
    const db = yield* Database
    return yield* db.client.withTransaction(effect)
  })

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

const encodeParams = (compiled: Compiled) =>
  Effect.forEach(compiled.params, (p) => Schema.encodeUnknownEffect(p.encoder)(p.value)).pipe(
    Effect.mapError((cause) => new EncodeError({ cause, sql: compiled.sql }))
  )

type RawRows = ReadonlyArray<Record<string, unknown>>

/** Encode parameters and run a compiled statement, returning raw driver rows. */
export const executeRaw = (
  operation: string,
  compile: (dialect: Dialect) => Compiled
): Effect.Effect<{ readonly rows: RawRows; readonly sql: string }, SqlError | EncodeError, Database> =>
  Effect.gen(function*() {
    const db = yield* Database
    const compiled = compile(db.dialect)
    yield* Effect.annotateCurrentSpan({ "db.query.text": compiled.sql, "db.system.name": db.dialect.name })
    const params = yield* encodeParams(compiled)
    const rows = yield* db.client.unsafe<Record<string, unknown>>(compiled.sql, params).withoutTransform
    return { rows, sql: compiled.sql }
  }).pipe(Effect.withSpan(`effect-orm.${operation}`))

/** Run a statement and decode its rows with `schema`. */
export const executeDecoded = <A>(
  operation: string,
  compile: (dialect: Dialect) => Compiled,
  prepare: (rows: RawRows) => ReadonlyArray<unknown>,
  schema: Schema.Codec<A, any, never, never>
): Effect.Effect<ReadonlyArray<A>, QueryError, Database> =>
  Effect.flatMap(executeRaw(operation, compile), ({ rows, sql }) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(prepare(rows)).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql }))
    ))
