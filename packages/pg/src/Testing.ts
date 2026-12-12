/**
 * Integration tests against a real Postgres: run each test in a transaction
 * that always rolls back, retrying only failures to connect, and attempt a
 * write that should fail without aborting the test's transaction.
 *
 * @module Testing
 */
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { isSqlError, type SqlError } from "effect/sql/SqlError";

/** What the helpers need from a client: `db.transaction` (nested calls are savepoints). */
export interface Transactional {
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
}

/** The `operation` labels `@effect/sql-pg` gives a failure to open a connection. */
const CONNECT_OPERATIONS = HashSet.make("acquireConnection", "connect");

/**
 * Whether `cause` is a `SqlError` that is safe to retry before a test body
 * ran: one the driver marks retryable (a connection SQLSTATE, a deadlock, a
 * timeout), or one raised while opening a connection, which a pool timeout or
 * `ECONNRESET` reports as an unknown error. A constraint or syntax error from
 * a test's own query is never retryable.
 */
export const isRetryableConnectFailure = (cause: unknown): boolean => {
  if (!isSqlError(cause)) return false;
  if (cause.isRetryable) return true;
  const operation = cause.reason.operation;
  return operation !== undefined && HashSet.has(CONNECT_OPERATIONS, operation);
};

/**
 * The test transaction failed for a reason of its own, not the test's: it
 * could not start, or it failed with something other than the rollback.
 * Raised as a defect.
 */
export class TestTransactionError extends Data.TaggedError("TestTransactionError")<{
  readonly message: string;
}> {}

class Rollback extends Data.TaggedError("effect-orm/Testing/Rollback") {}

const connectRetry = Schedule.max([
  Schedule.exponential(Duration.millis(250)),
  Schedule.recurs(5),
]).pipe(Schedule.jittered);

/**
 * Run `effect` in a transaction that is always rolled back, and return its
 * own result: its success, or its failure unchanged. A transaction the
 * effect opens becomes a savepoint inside the test's, so it sees the test's
 * writes. A failure to connect before the effect started is retried, up to
 * five times with backoff.
 *
 * Use a pool of one connection, so that every query of the test runs on the
 * transaction's connection.
 *
 * @example
 * ```ts
 * it.effect("creates a user", () =>
 *   rolledBack(db)(Effect.gen(function* () {
 *     yield* db.insert(users).values({ id: 1, name: "Ada" });
 *     expect(yield* db.select().from(users)).toHaveLength(1);
 *   })),
 * );
 * ```
 */
export const rolledBack =
  (db: Transactional) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
    Effect.suspend(() => {
      let result: Option.Option<Exit.Exit<A, E | SqlError>> = Option.none();
      const run = db
        .transaction(
          Effect.flatMap(Effect.exit(effect), (exit) => {
            result = Option.some(exit);
            return Effect.fail(new Rollback());
          }),
        )
        .pipe(
          Effect.retry({
            schedule: connectRetry,
            while: (error) => Option.isNone(result) && isRetryableConnectFailure(error),
          }),
        );
      return Effect.flatMap(Effect.exit(run), (outer) =>
        Option.match(result, {
          onNone: () =>
            Effect.die(
              new TestTransactionError({
                message: Exit.isFailure(outer)
                  ? `the test transaction failed before the test ran: ${String(outer.cause)}`
                  : "the test transaction never ran the test",
              }),
            ),
          onSome: (inner) =>
            Exit.isFailure(outer) &&
            !Option.exists(Exit.findErrorOption(outer), (error) => error instanceof Rollback)
              ? Effect.die(
                  new TestTransactionError({
                    message: `the test transaction failed: ${String(outer.cause)}`,
                  }),
                )
              : inner,
        }),
      );
    });

/**
 * Run `effect` in a savepoint and return its `Exit`, so a write that should
 * fail can be checked without aborting the enclosing transaction: Postgres
 * aborts the whole transaction on a failed statement unless it is rolled
 * back to a savepoint.
 */
export const attempt =
  (db: Transactional) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Exit.Exit<A, E | SqlError>, never, R> =>
    Effect.exit(db.transaction(effect));
