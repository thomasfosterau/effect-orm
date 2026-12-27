/**
 * What every query reports, besides its span: two metrics, and a hook for
 * anything request-scoped (e.g. counting a request's queries).
 *
 *     // Count the queries one request makes
 *     const count = yield* Ref.make(0)
 *     yield* handler.pipe(Observability.onQuery(() => Ref.update(count, (n) => n + 1)))
 *
 * Metrics are exported through whatever `Metric` exporter the program runs
 * with (e.g. `@effect/opentelemetry`).
 */
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";

/** One statement run against a database. */
export interface QueryEvent {
  /** `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE` or `EXECUTE` (`db.operation.name`). Migrations are not reported. */
  readonly operation: string;
  /** The table or view it targets (`db.collection.name`), when there is a single one. */
  readonly collection: Option.Option<string>;
  /** The SQL sent, with placeholders. */
  readonly sql: string;
  /** The dialect's name: `sqlite` or `postgres`. */
  readonly system: string;
  /** The declared database it ran on, when it ran through a client. */
  readonly database: Option.Option<string>;
  /** `read` statements go to a replica when there is one; `write`s to the primary. */
  readonly access: "read" | "write";
  /** From sending the statement to receiving every row (or the failure); for a stream, until it ends. */
  readonly duration: Duration.Duration;
  /** The error's tag when the statement failed, e.g. `SqlError` or `EncodeError`. */
  readonly failure: Option.Option<string>;
}

export type QueryHook = (event: QueryEvent) => Effect.Effect<void>;

/** The hooks queries in this effect report to. */
export const QueryHooks = Context.Reference<ReadonlyArray<QueryHook>>(
  "effect-orm/Observability/QueryHooks",
  { defaultValue: () => [] },
);

/**
 * Call `hook` after every statement `effect` runs, in the fiber that ran it.
 * Nested `onQuery` calls all run, outermost first.
 */
export const onQuery =
  (hook: QueryHook) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const hooks = yield* QueryHooks;
      return yield* Effect.provideService(effect, QueryHooks, [...hooks, hook]);
    });

/**
 * Statements run, by `db.operation.name`, `db.collection.name`,
 * `db.system.name`, `db.namespace` (the declared database) and `outcome`
 * (`success` or `failure`).
 */
export const queries = Metric.counter("effect_orm.queries", {
  description: "Statements run by effect-orm",
  incremental: true,
});

/** Statement durations, with the same attributes as `queries`. */
export const queryDuration = Metric.timer("effect_orm.query.duration", {
  description: "Time from sending a statement to receiving its result",
});

/** @internal Record one statement: metrics, then hooks. */
export const record = (event: QueryEvent): Effect.Effect<void> =>
  Effect.gen(function* () {
    const attributes = {
      "db.operation.name": event.operation,
      "db.collection.name": Option.getOrElse(event.collection, () => ""),
      "db.system.name": event.system,
      "db.namespace": Option.getOrElse(event.database, () => ""),
      outcome: Option.isNone(event.failure) ? "success" : "failure",
    };
    yield* Metric.update(Metric.withAttributes(queries, attributes), 1);
    yield* Metric.update(Metric.withAttributes(queryDuration, attributes), event.duration);
    const hooks = yield* QueryHooks;
    yield* Effect.forEach(hooks, (hook) => hook(event), { concurrency: 1, discard: true });
  });
