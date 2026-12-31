/**
 * The connections a query runs on: a primary `effect/sql` client, optional
 * read replicas, and the dialect used to render SQL. Clients (see
 * `Client.ts`) carry one per database, so queries built from a client need
 * nothing from the environment.
 *
 * Reads go to a replica (round robin, skipping one that recently failed to
 * connect, and retried elsewhere when one does) unless there are none, the query asked
 * for the primary (`.primary()`, `Client.primary`), it runs inside a
 * transaction, or the current request (`Client.request`) already wrote one
 * of the tables it reads. Writes always go to the primary.
 *
 * Writes invalidate the connection's `Reactivity` keys (see `invalidate`),
 * so reactive selects (`.reactive()`) re-run when a table they read changes.
 *
 * @internal
 */
import * as Inspectable from "effect/Inspectable";
import type { MutableRow } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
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
import { definedKeys } from "./internal/defined.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";

export interface Connection {
  readonly primary: SqlClient.SqlClient;
  readonly replicas: ReadonlyArray<SqlClient.SqlClient>;
  readonly dialect: Dialect;
  /** The declared database's name (`Database.make(name, ...)`), for spans. */
  readonly database?: string;
  /** Where writes are announced and reactive selects listen. */
  readonly reactivity: Reactivity.Reactivity;
  /** Which replica reads next, and which are resting after a connection failure. */
  readonly replicaState?: ReplicaState;
}

/**
 * The round-robin cursor over a connection's replicas, and until when (in
 * epoch milliseconds) each replica sits out after failing to connect.
 */
export interface ReplicaState {
  cursor: number;
  readonly downUntil: globalThis.Array<number>;
}

export const makeReplicaState = (replicas: number): ReplicaState => ({
  cursor: 0,
  downUntil: globalThis.Array.from({ length: replicas }, () => 0),
});

/**
 * How long a replica that failed to connect is left out of the rotation.
 * Its read, meanwhile, is retried on the next replica, or on the primary
 * when none is left. Defaults to 10 seconds.
 */
export const ReplicaRetryAfter = Context.Reference<Duration.Duration>(
  "effect-orm/ReplicaRetryAfter",
  { defaultValue: () => Duration.seconds(10) },
);

/** `Reactivity` keys: table names, or table names with row ids (`{ users: [1] }`). */
export type Keys =
  | ReadonlyArray<unknown>
  | Readonly<globalThis.Record<string, ReadonlyArray<unknown>>>;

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
    Option.isSome(tx)
      ? conn.primary.afterCommit(Effect.sync(() => conn.reactivity.invalidateUnsafe(keys)))
      : conn.reactivity.invalidate(keys),
  );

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
 * `Option.none()` outside a request, where writes are not tracked.
 */
export const RequestWrites = Context.Reference<
  Option.Option<
    MutableHashMap.MutableHashMap<SqlClient.SqlClient, MutableHashSet.MutableHashSet<string>>
  >
>("effect-orm/RequestWrites", { defaultValue: () => Option.none() });

/**
 * Run `effect` as one request: once it writes a table, its later reads of
 * that table go to the primary. Fibers it forks share the request. Inside
 * a request already, `effect` joins it.
 */
export const request = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const writes = yield* RequestWrites;
    return yield* Option.isSome(writes)
      ? effect
      : Effect.provideService(effect, RequestWrites, Option.some(MutableHashMap.empty()));
  });

/**
 * Count a write to `table` in the current request, if there is one. Inside a
 * transaction, count it once it commits, so a rolled-back write leaves later
 * reads on the replicas. Outside one, afterCommit runs at once.
 */
export const recordWrite = (conn: Connection, table: string): Effect.Effect<void> =>
  Effect.flatMap(RequestWrites, (writes) =>
    Option.match(writes, {
      onNone: () => Effect.void,
      onSome: (byPrimary) =>
        conn.primary.afterCommit(
          Effect.sync(() => {
            const tables = Option.getOrElse(MutableHashMap.get(byPrimary, conn.primary), () =>
              MutableHashSet.empty<string>(),
            );
            MutableHashSet.add(tables, table);
            MutableHashMap.set(byPrimary, conn.primary, tables);
          }),
        ),
    }),
  );

/** Connections built without replica state (by hand, in tests) get one here. */
const fallbackStates = new WeakMap<Connection, ReplicaState>();
const replicaStateOf = (conn: Connection): ReplicaState => {
  if (conn.replicaState) return conn.replicaState;
  let state = fallbackStates.get(conn);
  if (state === undefined)
    fallbackStates.set(conn, (state = makeReplicaState(conn.replicas.length)));
  return state;
};

/** Where a read runs: the primary, or the replica at `index`. */
type Target_ = { readonly _tag: "primary" } | { readonly _tag: "replica"; readonly index: number };

const primaryTarget: Target_ = { _tag: "primary" };

const isPrimary = (target: Target_): target is Extract<Target_, { readonly _tag: "primary" }> =>
  Predicate.isTagged(target, "primary");

/** Should this read go to the primary? Writes always do, and count towards read-your-writes. */
const routesToPrimary = (conn: Connection, access: Access): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (Predicate.isTagged(access, "write")) {
      yield* recordWrite(conn, access.table);
      return true;
    }
    if (Array.isReadonlyArrayEmpty(conn.replicas) || access.primary || (yield* ReadFromPrimary))
      return true;
    // Inside a transaction, read what the transaction wrote.
    const tx = yield* Effect.serviceOption(conn.primary.transactionService);
    if (Option.isSome(tx)) return true;
    // Read your writes: this request wrote one of the tables.
    const written = Option.flatMap(yield* RequestWrites, (byPrimary) =>
      MutableHashMap.get(byPrimary, conn.primary),
    );

    return (
      Option.isSome(written) &&
      access.tables.some((table) => MutableHashSet.has(written.value, table))
    );
  });

/** The next replica in the rotation that is not resting, skipping `tried`. */
const nextReplica = (
  conn: Connection,
  now: number,
  tried: MutableHashSet.MutableHashSet<number>,
): Target_ => {
  const state = replicaStateOf(conn);
  const count = conn.replicas.length;
  const next = Array.findFirst(
    Array.makeBy(count, (step) => (state.cursor + step) % count),
    (index) => !MutableHashSet.has(tried, index) && Array.getUnsafe(state.downUntil, index) <= now,
  );
  if (Option.isNone(next)) return primaryTarget;
  state.cursor = next.value + 1;
  return { _tag: "replica", index: next.value };
};

const clientOf = (conn: Connection, target: Target_): SqlClient.SqlClient =>
  Predicate.isTagged(target, "replica")
    ? Array.getUnsafe(conn.replicas, target.index)
    : conn.primary;

/** The client a statement should run on. */
export const clientFor = (conn: Connection, access: Access): Effect.Effect<SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (yield* routesToPrimary(conn, access)) return conn.primary;

    return clientOf(
      conn,
      nextReplica(conn, yield* Clock.currentTimeMillis, MutableHashSet.empty()),
    );
  });

const isConnectionError = (cause: unknown): boolean =>
  Predicate.isObjectOrArray(cause) &&
  // SAFETY: `cause` is an object; reading an absent property is `undefined`.
  (cause as { readonly _tag?: unknown })._tag === "SqlError" &&
  // SAFETY: `cause` is an object; reading an absent property is `undefined`.
  (cause as { readonly reason?: { readonly _tag?: unknown } }).reason?._tag === "ConnectionError";

/**
 * Run `use` on the client a statement should run on. A read on a replica
 * that fails to connect rests that replica (`ReplicaRetryAfter`) and runs
 * again on the next one, or on the primary when none is left.
 */
export const withClient = <A, E, R>(
  conn: Connection,
  access: Access,
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    if (yield* routesToPrimary(conn, access)) return yield* use(conn.primary);
    const tried = MutableHashSet.empty<number>();
    const attempt = (target: Target_): Effect.Effect<A, E, R> =>
      isPrimary(target)
        ? use(conn.primary)
        : use(clientOf(conn, target)).pipe(
            Effect.catchIf(isConnectionError, (error) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                const rest = Duration.toMillis(yield* ReplicaRetryAfter);
                replicaStateOf(conn).downUntil[target.index] = now + rest;
                MutableHashSet.add(tried, target.index);
                yield* Effect.logWarning(
                  `effect-orm: replica ${target.index} of "${conn.database ?? "database"}" failed to connect; retrying the read elsewhere`,
                ).pipe(Effect.annotateLogs({ cause: String(error) }));
                return yield* attempt(nextReplica(conn, now, tried));
              }),
            ),
          );
    return yield* attempt(nextReplica(conn, yield* Clock.currentTimeMillis, tried));
  });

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
  Predicate.isError(cause)
    ? cause.message
    : // An object without a usable toString (e.g. a null-prototype one) throws.
      Result.getOrElse(
        Result.try(() => String(cause)),
        () => Inspectable.toStringUnknown(cause),
      );

export type QueryError = SqlError | EncodeError | DecodeError;

/**
 * What a write (`insert`, `update`, `delete`, `db.batch`) fails with: a
 * query's errors, and constraint violations reported by the database.
 */
export type WriteError = QueryError | ConstraintViolation;

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

type RawRows = ReadonlyArray<MutableRow>;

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
          Predicate.isTagged(slot, "Param")
            ? Effect.map(Schema.encodeUnknownEffect(slot.encoder)(slot.value), (value) => [
                Statement.parameter(compiled.bind ? compiled.bind(value) : value),
              ])
            : Effect.succeed(slot.fragment.segments),
      ),
      (segments) => segments,
      { concurrency: 1 },
    ),
    (parts) => Statement.fragment(parts.flat()),
  ).pipe(Effect.mapError((cause) => new EncodeError({ cause, sql: compiled.sql })));

// ---------------------------------------------------------------------------
// Tracing
// ---------------------------------------------------------------------------

/** The kind of statement a builder runs, as OpenTelemetry's `db.operation.name`. */
export type Operation =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "MERGE"
  /** `db.execute`, whose statement effect-orm does not parse. */
  | "EXECUTE";

/** What effect-orm knows about a query, beyond what the driver's span records. */
export interface QuerySpan {
  /** `db.operation.name`. */
  readonly operation: Operation;
  /**
   * `db.collection.name`: the table or view the statement targets. Left
   * unset when a select reads more than one (joins) or a derived table.
   */
  readonly collection?: string;
  /** The declared database's name (`effect_orm.database`). */
  readonly database?: string;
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
const spanAttributes = (span: QuerySpan) =>
  Record.getSomes({
    "db.operation.name": Option.some(span.operation),
    "db.collection.name": Option.fromUndefinedOr(span.collection),
    "effect_orm.database": Option.fromUndefinedOr(span.database),
  });

/** What a builder passes to `executeRaw`; the connection adds the database. */
export type Target = Omit<QuerySpan, "database">;

const failureOf = (exit: Exit.Exit<unknown, unknown>): Option.Option<string> => {
  if (Exit.isSuccess(exit)) return Option.none();
  return Option.some(
    Option.match(Cause.findErrorOption(exit.cause), {
      onNone: () => (Cause.hasInterrupts(exit.cause) ? "Interrupted" : "Defect"),
      onSome: (error) =>
        Predicate.isObjectOrArray(error) && "_tag" in error && Predicate.isString(error._tag)
          ? error._tag
          : "Error",
    }),
  );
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
      collection: Option.fromUndefinedOr(target.collection),
      sql,
      system: conn.dialect.name,
      database: Option.fromUndefinedOr(conn.database),
      access: access._tag,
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
  access: Access,
) => Effect.Effect<{ readonly rows: RawRows; readonly sql: string }, SqlError | EncodeError> =
  Effect.fnUntraced(
    function* (
      conn: Connection,
      target: Target,
      compile: (dialect: Dialect) => Compiled,
      access: Access,
    ) {
      const compiled = compile(conn.dialect);
      const start = yield* Clock.currentTimeNanos;
      return yield* Effect.gen(function* () {
        const fragment = yield* toFragment(compiled);
        const rows = yield* withClient(
          conn,
          access,
          (sql) => sql<MutableRow>`${fragment}`.withoutTransform,
        );

        return { rows, sql: compiled.sql };
      }).pipe(Effect.onExit((exit) => report(conn, target, compiled.sql, access, start, exit)));
    },
    (effect, conn, target) =>
      Effect.withFiber((fiber) => {
        const span: QuerySpan = definedKeys({ ...target, database: conn.database });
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
  access: Access,
): Effect.Effect<ReadonlyArray<A>, QueryError> =>
  Effect.flatMap(executeRaw(conn, target, compile, access), ({ rows, sql }) =>
    decodeRows(prepare, schema)(rows, sql),
  );

/**
 * Each row schema's array decoder. Effect caches a compiled parser by AST, so
 * a new `Schema.Array` per query would compile its decoder again every time.
 */
const rowsDecoders = new WeakMap<
  Schema.Top,
  (input: unknown) => Effect.Effect<ReadonlyArray<unknown>, Schema.SchemaError>
>();

const rowsDecoder = <A>(schema: Schema.Codec<A, any, never, never>) => {
  let decoder = rowsDecoders.get(schema);
  if (decoder === undefined) {
    decoder = Schema.decodeUnknownEffect(Schema.Array(schema));
    rowsDecoders.set(schema, decoder);
  }
  // SAFETY: the decoder was built from `Schema.Array(schema)`, so it decodes an array of `A`.
  return decoder as (input: unknown) => Effect.Effect<ReadonlyArray<A>, Schema.SchemaError>;
};

/** Decode raw rows with a selection's schema. */
export const decodeRows = <A>(
  prepare: (rows: RawRows) => ReadonlyArray<unknown>,
  schema: Schema.Codec<A, any, never, never>,
) => {
  const decode = rowsDecoder(schema);
  return (rows: RawRows, sql: string): Effect.Effect<ReadonlyArray<A>, DecodeError> =>
    decode(prepare(rows)).pipe(Effect.mapError((cause) => new DecodeError({ cause, sql })));
};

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
  readonly keys?: Keys | ((result: unknown) => Keys);
  /** The table a write changes, whose declaration names its constraints. */
  readonly table?: Table.AnyTable;
  /** The table a write changes, for read-your-writes (`Client.request`). */
  readonly writes?: string;
}

// SAFETY: `Symbol.for` returns the same symbol for the same key; declaring it `unique` gives it a
// type of its own.
export const BatchStepId: unique symbol = Symbol.for("effect-orm/BatchStep") as any;

/** A query that can run as one statement of `db.batch`. */
export interface Batchable<A = any, E = any, R = any> extends Effect.Effect<A, E, R> {
  /** The statement, rendered once its application-side defaults have run. */
  readonly [BatchStepId]: () => Effect.Effect<BatchStep<A>>;
}

export const isBatchable = (input: unknown): input is Batchable =>
  Predicate.isObjectOrArray(input) && BatchStepId in input;

/**
 * Drivers whose `sql.batch` is one round trip and one implicit transaction.
 * Elsewhere `sql.batch` runs the statements one at a time, so `batch` wraps
 * it in a transaction to keep it atomic.
 */
const atomicBatchDrivers = HashSet.fromIterable(["pg", "libsql", "d1"]);

/**
 * Run statements as one `sql.batch` on the primary and decode each result.
 * Atomic on every driver: a failing statement keeps nothing.
 */
export const executeBatch = (
  conn: Connection,
  steps: ReadonlyArray<BatchStep<unknown>>,
): Effect.Effect<ReadonlyArray<unknown>, WriteError> =>
  Effect.gen(function* () {
    if (Array.isReadonlyArrayEmpty(steps)) return [];
    if (steps.some((step) => step.conn.primary !== conn.primary))
      return yield* Effect.die(
        new DeclarationError({
          message: "db.batch: every query must run on the database the batch runs on",
        }),
      );
    yield* Effect.annotateCurrentSpan({
      "db.operation.name": "BATCH",
      "db.operation.batch.size": steps.length,
      ...definedKeys({
        "effect_orm.database": conn.database === undefined ? undefined : conn.database,
      }),
    });
    const fragments = yield* Effect.forEach(steps, (step) => toFragment(step.compiled), {
      concurrency: 1,
    });
    // The builders alias their columns themselves, so no name transforms.
    const raw = conn.primary.withoutTransforms();
    const run = raw.batch(fragments.map((fragment) => raw<MutableRow>`${fragment}`));
    const inTransaction = Option.isSome(
      yield* Effect.serviceOption(conn.primary.transactionService),
    );
    const results = yield* (
      inTransaction || HashSet.has(atomicBatchDrivers, conn.primary.driver)
        ? run
        : conn.primary.withTransaction(run)
    ).pipe(
      classify(
        conn.dialect,
        steps.flatMap((step) => (step.table ? [step.table] : [])),
      ),
    );
    const decoded = yield* Effect.forEach(
      steps,
      // SAFETY: the driver returns one result set per statement, in order.
      (step, index) => step.decode(results[index] as RawRows, step.compiled.sql),
      { concurrency: 1 },
    );
    yield* Effect.forEach(
      steps,
      (step, index) =>
        Effect.andThen(
          step.writes === undefined ? Effect.void : recordWrite(conn, step.writes),
          step.keys === undefined
            ? Effect.void
            : invalidate(
                conn,
                Predicate.isFunction(step.keys) ? step.keys(decoded[index]) : step.keys,
              ),
        ),
      { concurrency: 1, discard: true },
    );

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
  access: Access,
): Stream.Stream<MutableRow, SqlError | EncodeError> =>
  Stream.unwrap(
    Effect.withFiber((fiber) => {
      const span: QuerySpan = definedKeys({ ...target, database: conn.database });
      return Effect.succeed(
        Stream.unwrap(
          Effect.gen(function* () {
            const compiled = compile(conn.dialect);
            const start = yield* Clock.currentTimeNanos;
            const fragment = yield* toFragment(compiled);
            const sql = (yield* clientFor(conn, access)).withoutTransforms();

            // Reported once the stream ends: its duration spans every row read.
            return sql<MutableRow>`${fragment}`.stream.pipe(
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
