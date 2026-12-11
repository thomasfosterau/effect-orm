/**
 * An effect/sql `SqlClient` inside PL/v8: statements run through
 * `plv8.execute`, in the transaction of the statement that called the
 * function.
 *
 * A function cannot begin or commit a transaction, so `withTransaction`
 * runs its effect as it is: a failure that leaves the function fails the
 * calling statement, and Postgres rolls back everything the function did.
 * To recover from a failed statement and go on, use `Plv8.subtransaction`.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Stream from "effect/Stream";
import * as Client from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import {
  AuthorizationError,
  ConstraintError,
  DeadlockError,
  LockTimeoutError,
  SerializationError,
  SqlError,
  SqlSyntaxError,
  StatementTimeoutError,
  UniqueViolation,
  UnknownError,
} from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { api as plv8 } from "./Plv8.ts";

const field = (cause: unknown, name: string): string | undefined => {
  if (typeof cause !== "object" || cause === null || !(name in cause)) return undefined;
  const value = (cause as Record<string, unknown>)[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/** PL/v8 errors carry the SQLSTATE as `sqlerrcode`, and the constraint as `constraint_name`. */
const classify = (cause: unknown, operation: string) => {
  const props = { cause, message: "Failed to execute statement", operation };
  const code = field(cause, "sqlerrcode") ?? field(cause, "code");
  const constraint = field(cause, "constraint_name") ?? field(cause, "constraint") ?? "unknown";
  if (code === undefined) return new UnknownError(props);
  if (code === "23505") return new UniqueViolation({ ...props, constraint });
  if (code.startsWith("23")) return new ConstraintError(props);
  if (code === "40P01") return new DeadlockError(props);
  if (code === "40001") return new SerializationError(props);
  if (code === "55P03") return new LockTimeoutError(props);
  if (code === "57014") return new StatementTimeoutError(props);
  if (code === "42501") return new AuthorizationError(props);
  if (code.startsWith("42")) return new SqlSyntaxError(props);
  return new UnknownError(props);
};

const run = (operation: string, sql: string, params: ReadonlyArray<unknown>) =>
  Effect.try({
    try: () => {
      const result = plv8().execute(sql, params);
      return typeof result === "number" ? [] : result;
    },
    catch: (cause) => new SqlError({ reason: classify(cause, operation) }),
  });

const values = (rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.map((row) => Object.values(row));

type Transform = (<A extends object>(rows: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined;

const connection: Connection = {
  execute: (sql, params, transform: Transform) =>
    transform ? Effect.map(run("execute", sql, params), transform) : run("execute", sql, params),
  executeUnprepared: (sql, params, transform: Transform) =>
    transform
      ? Effect.map(run("executeUnprepared", sql, params), transform)
      : run("executeUnprepared", sql, params),
  executeRaw: (sql, params) =>
    Effect.try({
      try: () => plv8().execute(sql, params),
      catch: (cause) => new SqlError({ reason: classify(cause, "executeRaw") }),
    }),
  executeValues: (sql, params) => Effect.map(run("executeValues", sql, params), values),
  executeValuesUnprepared: (sql, params) =>
    Effect.map(run("executeValuesUnprepared", sql, params), values),
  executeStream: (sql, params, transform: Transform) =>
    Stream.fromArrayEffect(
      transform
        ? Effect.map(run("executeStream", sql, params), transform)
        : run("executeStream", sql, params),
    ),
};

const escape = /* @__PURE__ */ Statement.defaultEscape('"');

/** Postgres's compiler: `$1` placeholders, double-quoted identifiers. */
export const compiler: Statement.Compiler = /* @__PURE__ */ Statement.makeCompiler({
  dialect: "pg",
  placeholder: (i) => `$${i}`,
  onIdentifier: escape,
  onRecordUpdate: (placeholders, valueAlias, valueColumns, values, returning) => [
    `(values ${placeholders}) AS ${valueAlias}${valueColumns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
    returning ? values.flat().concat(returning[1]) : values.flat(),
  ],
  onCustom: () => {
    throw new Error("effect-orm-plv8: custom statement fragments are not supported");
  },
});

const noop = () => Effect.void;

/** A `SqlClient` over `plv8.execute`. */
export const make = /* @__PURE__ */ Effect.gen(function* () {
  return yield* Client.make({
    driver: "plv8",
    acquirer: Effect.succeed(connection),
    borrower: (f) => f(connection),
    compiler,
    spanAttributes: [["db.system.name", "postgresql"]],
    // Already inside the caller's transaction: nothing to begin or commit.
    begin: noop,
    commit: noop,
    // SPI refuses SAVEPOINT and ROLLBACK, so nested transactions do nothing
    // and there is nothing to clean up; see `Plv8.subtransaction`.
    savepoint: () => "SELECT 1",
    isTransaction: () => false,
  });
});

/** Provides the `SqlClient` over `plv8.execute`. */
export const layer: Layer.Layer<Client.SqlClient> = /* @__PURE__ */ Layer.provide(
  Layer.effect(Client.SqlClient, make),
  Reactivity.layer,
);
