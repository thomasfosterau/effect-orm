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
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { classify, type ConstraintViolation } from "./DatabaseError.ts";
import { type Compiled, type Dialect, splitSlots } from "./Dialect.ts";
import * as Observability from "./Observability.ts";
import type * as Table from "./Table.ts";

export interface Connection {
  readonly primary: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
  /** The declared database's name (`Database.make(name, ...)`), for spans. */
  readonly database?: string | undefined;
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

/**
 * What a write (`insert`, `update`, `delete`, `db.batch`) fails with: a
 * query's errors, and constraint violations reported by the database.
 */
export type WriteError = QueryError | ConstraintViolation;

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

// ---------------------------------------------------------------------------
// Tracing
// ---------------------------------------------------------------------------

/** The kind of statement a builder runs, as OpenTelemetry's `db.operation.name`. */
export type Operation = "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/** What effect-orm knows about a query, beyond what the driver's span records. */
export interface QuerySpan {
  /** `db.operation.name`. */
  readonly operation: Operation;
  /**
   * `db.collection.name`: the table or view the statement targets. Left
   * unset when a select reads more than one (joins) or a derived table.
   */
  readonly collection?: string | undefined;
  /** The declared database's name (`effect_orm.database`). */
  readonly database?: string | undefined;
}

/**
 * The default query span name, per the OpenTelemetry database conventions:
 * `{db.operation.name} {db.collection.name}` (e.g. `SELECT users`), or the
 * operation alone when there is no single collection.
 */
export const spanName = (span: QuerySpan): string =>
  span.collection === undefined ? span.operation : `${span.operation} ${span.collection}`;

/**
 * Names the span effect-orm opens around each query. Provide another function
 * to change it, as `effect/sql`'s `Statement.SpanNameGenerator` does for the
 * driver's statement spans. Resolved when each query runs.
 *
 * @example
 *   Effect.provideService(effect, Client.SpanNameGenerator, (span) => `db ${span.operation}`)
 */
export const SpanNameGenerator = Context.Reference<(span: QuerySpan) => string>(
  "effect-orm/SpanNameGenerator",
  { defaultValue: () => spanName },
);

/**
 * The span's attributes: only what the driver's child span does not carry.
 * The driver records `db.system.name`, `db.namespace`, `db.query.text` and
 * the server address with their OpenTelemetry values.
 */
const spanAttributes = (span: QuerySpan): Record<string, string> => {
  const attributes: Record<string, string> = { "db.operation.name": span.operation };
  if (span.collection !== undefined) attributes["db.collection.name"] = span.collection;
  if (span.database !== undefined) attributes["effect_orm.database"] = span.database;
  return attributes;
};

/** What a builder passes to `executeRaw`; the connection adds the database. */
export type Target = Omit<QuerySpan, "database">;

const failureOf = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined;
  return Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => (Cause.hasInterrupts(exit.cause) ? "Interrupted" : "Defect"),
    onSome: (error) =>
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      typeof error._tag === "string"
        ? error._tag
        : "Error",
  });
};

/** Report a finished statement to `Observability`: metrics, then hooks. */
const report = (
  conn: Connection,
  target: Target,
  sql: string,
  access: Access,
  start: bigint,
  exit: Exit.Exit<unknown, unknown>,
) =>
  Effect.flatMap(Clock.currentTimeNanos, (end) =>
    Observability.record({
      operation: target.operation,
      collection: target.collection,
      sql,
      system: conn.dialect.name,
      database: conn.database,
      access,
      duration: Duration.nanos(end - start),
      failure: failureOf(exit),
    }),
  );

/**
 * Encode parameters and run a compiled statement, returning raw driver rows.
 * Every run is reported to `Observability` (metrics and hooks), failed ones
 * included.
 */
export const executeRaw: (
  conn: Connection,
  target: Target,
  compile: (dialect: Dialect) => Compiled,
  access?: Access,
) => Effect.Effect<{ readonly rows: RawRows; readonly sql: string }, SqlError | EncodeError> =
  Effect.fnUntraced(
    function* (
      conn: Connection,
      target: Target,
      compile: (dialect: Dialect) => Compiled,
      access: Access = "write",
    ) {
      const compiled = compile(conn.dialect);
      const start = yield* Clock.currentTimeNanos;
      return yield* Effect.gen(function* () {
        const fragment = yield* toFragment(compiled);
        const sql = yield* clientFor(conn, access);
        const rows = yield* sql<Record<string, unknown>>`${fragment}`.withoutTransform;
        return { rows, sql: compiled.sql };
      }).pipe(Effect.onExit((exit) => report(conn, target, compiled.sql, access, start, exit)));
    },
    (effect, conn, target) =>
      Effect.withFiber((fiber) => {
        const span: QuerySpan = { ...target, database: conn.database };
        return Effect.withSpan(effect, fiber.getRef(SpanNameGenerator)(span), {
          attributes: spanAttributes(span),
        });
      }),
  );

/** Run a statement and decode its rows with `schema`. */
export const executeDecoded = <A>(
  conn: Connection,
  target: Target,
  compile: (dialect: Dialect) => Compiled,
  prepare: (rows: RawRows) => ReadonlyArray<unknown>,
  schema: Schema.Codec<A, any, never, never>,
  access: Access = "write",
): Effect.Effect<ReadonlyArray<A>, QueryError> =>
  Effect.flatMap(executeRaw(conn, target, compile, access), ({ rows, sql }) =>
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
  /**
   * The `Reactivity` keys a write invalidates once the batch succeeds, or a
   * function of the statement's decoded result that gives them.
   */
  readonly keys?: Keys | ((result: unknown) => Keys) | undefined;
  /** The table a write changes, whose declaration names its constraints. */
  readonly table?: Table.AnyTable | undefined;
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
): Effect.Effect<ReadonlyArray<unknown>, WriteError> =>
  Effect.gen(function* () {
    if (steps.length === 0) return [];
    for (const step of steps) {
      if (step.conn.primary !== conn.primary)
        return yield* Effect.die(
          new Error("db.batch: every query must run on the database the batch runs on"),
        );
    }
    yield* Effect.annotateCurrentSpan({
      "db.operation.name": "BATCH",
      "db.operation.batch.size": steps.length,
      ...(conn.database === undefined ? {} : { "effect_orm.database": conn.database }),
    });
    const fragments = yield* Effect.forEach(steps, (step) => toFragment(step.compiled));
    // The builders alias their columns themselves, so no name transforms.
    const raw = conn.primary.withoutTransforms();
    const run = raw.batch(fragments.map((fragment) => raw<Record<string, unknown>>`${fragment}`));
    const inTransaction = Option.isSome(
      yield* Effect.serviceOption(conn.primary.transactionService),
    );
    const results = yield* (
      inTransaction || atomicBatchDrivers.has(conn.primary.driver)
        ? run
        : conn.primary.withTransaction(run)
    ).pipe(
      classify(
        conn.dialect,
        steps.flatMap((step) => (step.table ? [step.table] : [])),
      ),
    );
    const decoded = yield* Effect.forEach(steps, (step, i) =>
      step.decode(results[i] as RawRows, step.compiled.sql),
    );
    for (const [i, step] of steps.entries()) {
      if (!step.keys) continue;
      yield* invalidate(conn, typeof step.keys === "function" ? step.keys(decoded[i]) : step.keys);
    }
    return decoded;
  }).pipe(
    // OpenTelemetry names batches `BATCH`; the driver's child span records the SQL.
    Effect.withSpan("BATCH"),
  );

/**
 * Whether this dialect's `effect/sql` drivers implement `Statement.stream`.
 * In effect 4.2 the Postgres drivers do (`sql-pg` with a cursor, `sql-pglite`
 * from one result); the SQLite ones (`sql-sqlite-node`, `sql-d1`,
 * `sql-libsql`) die with "executeStream not implemented", so streams over
 * them must be built from ordinary queries.
 */
export const streamsNatively = (dialect: Dialect): boolean => dialect.name === "postgres";

/**
 * Stream a compiled statement's raw rows with the driver's `Statement.stream`
 * (on Postgres, a cursor). Only for dialects where `streamsNatively` holds.
 * Transforms are off, as in `executeRaw`: rows keep the compiled aliases.
 */
export const streamRaw = (
  conn: Connection,
  target: Target,
  compile: (dialect: Dialect) => Compiled,
  access: Access = "read",
): Stream.Stream<Record<string, unknown>, SqlError | EncodeError> =>
  Stream.unwrap(
    Effect.withFiber((fiber) => {
      const span: QuerySpan = { ...target, database: conn.database };
      return Effect.succeed(
        Stream.unwrap(
          Effect.gen(function* () {
            const compiled = compile(conn.dialect);
            const start = yield* Clock.currentTimeNanos;
            const fragment = yield* toFragment(compiled);
            const sql = (yield* clientFor(conn, access)).withoutTransforms();
            // Reported once the stream ends: its duration spans every row read.
            return sql<Record<string, unknown>>`${fragment}`.stream.pipe(
              Stream.onExit((exit) => report(conn, target, compiled.sql, access, start, exit)),
            );
          }),
        ).pipe(
          Stream.withSpan(fiber.getRef(SpanNameGenerator)(span), {
            attributes: spanAttributes(span),
          }),
        ),
      );
    }),
  );
