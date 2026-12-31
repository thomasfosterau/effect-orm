/**
 * Postgres session settings and explicit locks, as effects on the current
 * connection (inside `db.transaction`, the transaction's).
 *
 *     db.transaction(
 *       Effect.gen(function* () {
 *         yield* Session.set("app.user_id", userId, { local: true })
 *         yield* Session.lockTable([accounts], "share row exclusive")
 *         yield* Session.advisoryXactLock("billing")
 *         ...
 *       }),
 *     )
 *
 * - `set` / `show` / `reset`: configuration parameters, built-in
 *   (`statement_timeout`) or custom (`app.user_id`, which row-level security
 *   policies read with `Postgres.currentSetting`). `local: true` lasts until
 *   the end of the transaction, like `SET LOCAL`.
 * - `lockTable`: `LOCK TABLE ... IN <mode> MODE [NOWAIT]`, inside a
 *   transaction.
 * - advisory locks: application-defined locks on a key, held for the
 *   session (`advisoryLock`, released with `advisoryUnlock`) or until the
 *   transaction ends (`advisoryXactLock`); the `try` forms return whether
 *   they got it instead of waiting. A key is a number or bigint, two 32-bit
 *   integers, or a string (hashed with `hashtext`).
 *
 * `SET ROLE` is `setRole` / `resetRole`.
 *
 * A pooled client may run each statement outside a transaction on another
 * connection, so session-wide settings and session advisory locks belong
 * inside `db.transaction` (or on a dedicated connection), where every
 * statement shares one.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Table } from "@thomasfosterau/effect-orm";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";

type Session<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

const quote = Dialect.postgres.quote;

const run = <A extends object>(statement: string, params: ReadonlyArray<unknown> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(statement, params).withoutTransform);

/** A parameter's name as SQL: each dotted part quoted (`"app"."user_id"`). */
const parameter = (name: string) => name.split(".").map(quote).join(".");

/**
 * Set a parameter (`set_config`). With `local: true`, until the end of the
 * transaction (`SET LOCAL`); otherwise for the session.
 */
export const set = (
  name: string,
  value: string | number | boolean,
  options?: { readonly local?: boolean },
): Session<void> =>
  Effect.asVoid(
    run(`SELECT set_config($1, $2, ${options?.local ? "true" : "false"})`, [name, String(value)]),
  );

/**
 * A parameter's value (`SHOW`), or `Option.none()` for a custom parameter
 * that is not set.
 */
export const show = (name: string): Session<Option.Option<string>> =>
  Effect.map(
    run<{ value: SqlNullable<string> }>(`SELECT current_setting($1, true) AS value`, [name]),
    (rows) => Option.fromNullishOr(rows[0]?.value),
  );

/** Back to the parameter's default (`RESET`); `"all"` resets every one. */
export const reset = (name: string): Session<void> =>
  Effect.asVoid(run(name.toLowerCase() === "all" ? "RESET ALL" : `RESET ${parameter(name)}`));

/**
 * `SET [LOCAL] ROLE`: run as another role (one the connecting role is a
 * member of), so its privileges and row-level security policies apply.
 */
export const setRole = (
  role: string | { readonly name: string },
  options?: { readonly local?: boolean },
): Session<void> =>
  Effect.asVoid(
    run(
      `SET${options?.local ? " LOCAL" : ""} ROLE ${quote(Predicate.isString(role) ? role : role.name)}`,
    ),
  );

/** `RESET ROLE`: back to the role that connected. */
export const resetRole: Session<void> = Effect.asVoid(run("RESET ROLE"));

// ---------------------------------------------------------------------------
// LOCK TABLE
// ---------------------------------------------------------------------------

/** Table lock modes, weakest first. */
export type LockMode =
  | "access share"
  | "row share"
  | "row exclusive"
  | "share update exclusive"
  | "share"
  | "share row exclusive"
  | "exclusive"
  | "access exclusive";

/**
 * `LOCK TABLE ... IN <mode> MODE`: held until the transaction ends, so call
 * it inside `db.transaction`. `nowait` fails at once instead of waiting.
 * The mode defaults to `access exclusive`, as in Postgres.
 */
export const lockTable = (
  tables: ReadonlyArray<Table.AnyTable>,
  mode: LockMode = "access exclusive",
  options?: { readonly nowait?: boolean },
): Session<void> => {
  if (Array.isReadonlyArrayEmpty(tables)) return Effect.void;
  const names = tables.map((table) => {
    const tableMeta = Table.meta(table);
    return Dialect.quoteQualified(
      Dialect.postgres,
      Option.fromUndefinedOr(tableMeta.namespace),
      tableMeta.sqlName,
    );
  });
  return Effect.asVoid(
    run(
      `LOCK TABLE ${names.join(", ")} IN ${mode.toUpperCase()} MODE${options?.nowait ? " NOWAIT" : ""}`,
    ),
  );
};

// ---------------------------------------------------------------------------
// Advisory locks
// ---------------------------------------------------------------------------

/** An advisory lock's key: one 64-bit integer, two 32-bit ones, or a string (hashed). */
export type AdvisoryKey = number | bigint | string | readonly [number, number];

const keyArgs = (key: AdvisoryKey): { sql: string; params: ReadonlyArray<unknown> } =>
  Predicate.isString(key)
    ? { sql: "hashtext($1)", params: [key] }
    : Predicate.isNumber(key) || Predicate.isBigInt(key)
      ? { sql: "$1::int8", params: [String(key)] }
      : { sql: "$1::int4, $2::int4", params: [key[0], key[1]] };

const advisory = (fn: string, key: AdvisoryKey, shared: boolean) => {
  const keyArgsResult = keyArgs(key);
  const name = shared
    ? fn.replace(/_lock$/, "_lock_shared").replace(/_unlock$/, "_unlock_shared")
    : fn;
  return run<{ ok: SqlNullable<boolean> }>(
    `SELECT ${name}(${keyArgsResult.sql}) AS ok`,
    keyArgsResult.params,
  );
};

interface LockOptions {
  /** A shared lock: others may hold it shared too, but not exclusively. */
  readonly shared?: boolean;
}

/** `pg_advisory_lock`: wait for the lock, held until `advisoryUnlock` or the session ends. */
export const advisoryLock = (key: AdvisoryKey, options?: LockOptions): Session<void> =>
  Effect.asVoid(advisory("pg_advisory_lock", key, options?.shared === true));

/** `pg_try_advisory_lock`: take the lock if it is free, and say whether it was. */
export const tryAdvisoryLock = (key: AdvisoryKey, options?: LockOptions): Session<boolean> =>
  Effect.map(
    advisory("pg_try_advisory_lock", key, options?.shared === true),
    (result) => result[0]?.ok === true,
  );

/** `pg_advisory_unlock`: release a session lock; `false` if it was not held. */
export const advisoryUnlock = (key: AdvisoryKey, options?: LockOptions): Session<boolean> =>
  Effect.map(
    advisory("pg_advisory_unlock", key, options?.shared === true),
    (result) => result[0]?.ok === true,
  );

/** `pg_advisory_unlock_all`: release every session lock this session holds. */
export const advisoryUnlockAll: Session<void> = Effect.asVoid(
  run("SELECT pg_advisory_unlock_all()"),
);

/** `pg_advisory_xact_lock`: wait for the lock, held until the transaction ends. */
export const advisoryXactLock = (key: AdvisoryKey, options?: LockOptions): Session<void> =>
  Effect.asVoid(advisory("pg_advisory_xact_lock", key, options?.shared === true));

/** `pg_try_advisory_xact_lock`: take the lock until the transaction ends if it is free. */
export const tryAdvisoryXactLock = (key: AdvisoryKey, options?: LockOptions): Session<boolean> =>
  Effect.map(
    advisory("pg_try_advisory_xact_lock", key, options?.shared === true),
    (result) => result[0]?.ok === true,
  );
