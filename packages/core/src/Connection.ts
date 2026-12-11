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
import * as Option from "effect/Option";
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
    decodeRows(prepare, schema)(rows, sql),
  );

/** Decode raw rows with a selection's schema. */
export const decodeRows =
  <A>(
    prepare: (rows: RawRows) => ReadonlyArray<unknown>,
    schema: Schema.Codec<A, any, never, never>,
  ) =>
  (rows: RawRows, sql: string): Effect.Effect<ReadonlyArray<A>, DecodeError> =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(prepare(rows)).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    );

// ---------------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------------

/** One statement of a batch: what to run, where, and how to read its rows. */
export interface BatchStep<A> {
  readonly conn: Connection;
  readonly compiled: Compiled;
  readonly decode: (rows: RawRows, sql: string) => Effect.Effect<A, DecodeError>;
}

export const BatchStepId: unique symbol = Symbol.for("effect-orm/BatchStep") as any;

/** A query that can run as one statement of `db.batch`. */
export interface Batchable<A = any, E = any, R = any> extends Effect.Effect<A, E, R> {
  readonly [BatchStepId]: () => BatchStep<A>;
}

export const isBatchable = (u: unknown): u is Batchable =>
  typeof u === "object" && u !== null && BatchStepId in u;

/**
 * Drivers whose `sql.batch` is one round trip and one implicit transaction.
 * Elsewhere `sql.batch` runs the statements one at a time, so `batch` wraps
 * it in a transaction to keep it atomic.
 */
const atomicBatchDrivers = new Set(["pg", "libsql", "d1"]);

/**
 * Run statements as one `sql.batch` on the primary and decode each result.
 * Atomic on every driver: a failing statement keeps nothing.
 */
export const executeBatch = (
  conn: Connection,
  steps: ReadonlyArray<BatchStep<unknown>>,
): Effect.Effect<ReadonlyArray<unknown>, QueryError> =>
  Effect.gen(function* () {
    if (steps.length === 0) return [];
    for (const step of steps) {
      if (step.conn.primary !== conn.primary)
        return yield* Effect.die(
          new Error("db.batch: every query must run on the database the batch runs on"),
        );
    }
    yield* Effect.annotateCurrentSpan({
      "db.query.text": steps.map((s) => s.compiled.sql).join("; "),
      "db.system.name": conn.dialect.name,
      "db.operation.batch.size": steps.length,
    });
    const fragments = yield* Effect.forEach(steps, (step) => toFragment(step.compiled));
    // The builders alias their columns themselves, so no name transforms.
    const raw = conn.primary.withoutTransforms();
    const run = raw.batch(fragments.map((fragment) => raw<Record<string, unknown>>`${fragment}`));
    const inTransaction = Option.isSome(
      yield* Effect.serviceOption(conn.primary.transactionService),
    );
    const results = yield* inTransaction || atomicBatchDrivers.has(conn.primary.driver)
      ? run
      : conn.primary.withTransaction(run);
    return yield* Effect.forEach(steps, (step, i) =>
      step.decode(results[i] as RawRows, step.compiled.sql),
    );
  }).pipe(Effect.withSpan("effect-orm.batch"));
