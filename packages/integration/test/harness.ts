/**
 * Test harnesses: one per database the shared suites run against.
 *
 * Like Drizzle's `pg-common.ts` (one suite, many drivers) and Prisma's
 * functional test matrix (one suite, many providers), every suite in
 * `suites/` is a function of a `Harness`. A harness says how to open a
 * fresh, isolated database, which column constructors and migrator to use,
 * and which dialect it speaks.
 *
 * - `sqlite`   `node:sqlite` in memory, through `@effect/sql-sqlite-node`
 * - `pglite`   PGlite (Postgres compiled to WASM), instances shared by a
 *              test file's tests, one schema per test (like `postgres`)
 * - `postgres` a real Postgres server at `POSTGRES_URL`, one schema per
 *              test (`search_path`), dropped afterwards. Skipped when
 *              `POSTGRES_URL` is not set.
 */
import * as Formatter from "effect/Formatter";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import { PgClient } from "@effect/sql-pg";
import { PgliteClient } from "@effect/sql-pglite";
import { PGlite } from "@electric-sql/pglite";
import { SqliteClient } from "@effect/sql-sqlite-node";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import {
  Client,
  type Database,
  Dialect,
  type Json,
  type Migration,
} from "@thomasfosterau/effect-orm";
import type { AnyCodec, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { it } from "@effect/vitest";
import { affecting, type BugId } from "./bugs.ts";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";

type Codec<T> = Schema.Codec<T, any, never, never>;

/**
 * The column constructors every dialect offers, typed by what they decode
 * to. Suites build their schema from these, so the same test reads the
 * same rows on every database.
 */
export interface Columns {
  readonly integer: () => ColumnBuilder<Codec<number>>;
  readonly real: () => ColumnBuilder<Codec<number>>;
  readonly text: () => ColumnBuilder<Codec<string>>;
  readonly boolean: () => ColumnBuilder<Codec<boolean>>;
  readonly timestamp: () => ColumnBuilder<Codec<DateTime.Utc>>;
  /** `TEXT` on SQLite, `jsonb` on Postgres; works with the typed `Json` functions. */
  readonly json: <S extends AnyCodec>(schema: S) => ColumnBuilder<Json.JsonCodec<Json.Kind, S>>;
  readonly literals: <const L extends ReadonlyArray<string>>(
    values: L,
  ) => ColumnBuilder<Codec<L[number]>>;
  /** A SQL default expression for `timestamp()` columns. */
  readonly nowSql: string;
}

export interface Migrator {
  readonly apply: Migration.Migrator["apply"];
  readonly plan: Migration.Migrator["plan"];
  readonly baseline: Migration.Migrator["baseline"];
  readonly history: Migration.Migrator["history"];
}

export type Env = SqlClient.SqlClient | Reactivity.Reactivity | Scope.Scope;

export interface Harness {
  readonly name: "sqlite" | "sqlite-safe-integers" | "pglite" | "postgres";
  readonly dialect: Dialect.Dialect;
  /**
   * Run every test with `SqlClient.SafeIntegers` on, so drivers that honour
   * it (`@effect/sql-sqlite-node`) return integers as `bigint`.
   */
  readonly safeIntegers?: boolean;
  readonly columns: Columns;
  readonly migrator: Migrator;
  /** False when the database is not available here (e.g. no `POSTGRES_URL`). */
  readonly available: boolean;
  /**
   * Open a fresh, empty database. Closed (and cleaned up) with the scope. A
   * database that fails to open is a broken test environment, so it dies.
   */
  readonly connect: Effect.Effect<SqlClient.SqlClient, never, Scope.Scope | Reactivity.Reactivity>;
}

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

export const sqlite: Harness = {
  name: "sqlite",
  dialect: Dialect.sqlite,
  columns: {
    integer: Sqlite.Column.integer,
    real: Sqlite.Column.real,
    text: Sqlite.Column.text,
    boolean: Sqlite.Column.boolean,
    timestamp: Sqlite.Column.timestamp,
    json: Sqlite.Column.json,
    literals: Sqlite.Column.literals,
    nowSql: Sqlite.Column.nowMillis,
  },
  migrator: Sqlite.Migrator,
  available: true,
  connect: SqliteClient.make({ filename: ":memory:" }).pipe(Effect.orDie),
};

/**
 * SQLite again, with `SqlClient.SafeIntegers` on: every integer the driver
 * reads comes back as a `bigint`.
 */
export const sqliteSafeIntegers: Harness = {
  ...sqlite,
  name: "sqlite-safe-integers",
  safeIntegers: true,
};

const pgColumns: Columns = {
  integer: Pg.Column.integer,
  real: Pg.Column.doublePrecision,
  text: Pg.Column.text,
  boolean: Pg.Column.boolean,
  timestamp: Pg.Column.timestamp,
  json: Pg.Column.jsonb,
  literals: Pg.Column.literals,
  nowSql: Pg.Column.nowSql,
};

let schemaCounter = 0;

/**
 * PGlite instances shared by a test file's tests. Booting PGlite's WASM
 * Postgres takes over a second, and the suite has hundreds of tests, so a
 * fresh instance per test made this file most of CI's time. A test borrows a
 * free instance and isolates by schema, exactly as on the real server; a
 * test that opens several databases at once (replicas, per-database
 * clients) borrows one instance for each, so they stay separate.
 */
/** A test database could not be set up. */
export class SetupError extends Schema.TaggedError<SetupError>("integration/SetupError")(
  "SetupError",
  { message: Schema.String },
) {}

const idlePglite: globalThis.Array<PGlite> = [];

const borrowPglite = Effect.acquireRelease(
  Effect.tryPromise({
    try: async () => idlePglite.pop() ?? (await PGlite.create()),
    catch: (cause) => new SetupError({ message: `PGlite failed to start: ${String(cause)}` }),
  }),
  (instance) => Effect.sync(() => idlePglite.push(instance)),
);

export const pglite: Harness = {
  name: "pglite",
  dialect: Dialect.postgres,
  columns: pgColumns,
  migrator: Pg.Migrator,
  available: true,
  connect: Effect.gen(function* () {
    const liveClient = yield* borrowPglite;
    const schema = `t_${schemaCounter++}`;
    // A PGlite instance is one session: undo what the last test left behind
    // (an open transaction, SET ROLE, settings) before handing it on.
    const exec = (statements: string) =>
      Effect.tryPromise({
        try: () => liveClient.exec(statements),
        catch: (cause) => new SetupError({ message: `${statements}: ${String(cause)}` }),
      });
    const reset = Effect.suspend(() =>
      exec(
        `${liveClient.isInTransaction() ? "ROLLBACK; " : ""}RESET ALL; RESET ROLE; RESET SESSION AUTHORIZATION;`,
      ),
    );
    yield* reset;
    yield* Effect.acquireRelease(
      exec(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}", public;`),
      () => reset.pipe(Effect.andThen(exec(`DROP SCHEMA "${schema}" CASCADE;`)), Effect.ignore),
    );
    return yield* PgliteClient.make({ liveClient });
  }).pipe(Effect.orDie),
};

export const postgresUrl = process.env.POSTGRES_URL;

export const postgres: Harness = {
  name: "postgres",
  dialect: Dialect.postgres,
  columns: pgColumns,
  migrator: Pg.Migrator,
  available: postgresUrl !== undefined && postgresUrl !== "",
  connect: Effect.gen(function* () {
    const url = Redacted.make(postgresUrl ?? "");
    const schema = `t_${process.pid}_${Date.now().toString(36)}_${schemaCounter++}`;
    const admin = yield* PgClient.make({ url, maxConnections: 1 });
    yield* Effect.acquireRelease(admin.unsafe(`CREATE SCHEMA "${schema}"`), () =>
      admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`).pipe(Effect.ignore),
    );
    return yield* PgClient.make({
      url,
      maxConnections: 4,
      // public last, for extension types (pgvector) installed there.
      startupParameters: { search_path: `${schema}, public` },
    });
  }).pipe(Effect.orDie),
};

export const harnesses: ReadonlyArray<Harness> = [sqlite, sqliteSafeIntegers, pglite, postgres];

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** A layer with a fresh database from `h`. */
export const layer = (h: Harness): Layer.Layer<SqlClient.SqlClient> =>
  Layer.effect(SqlClient.SqlClient, h.connect).pipe(Layer.provide(Reactivity.layer));

/** `effect` with `SqlClient.SafeIntegers` set as `h` asks. */
const withSafeIntegers = <A, E, R>(h: Harness, effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, SqlClient.SafeIntegers, h.safeIntegers ?? false);

/** Run `effect` against a fresh database from `h`. */
export const run = <A, E>(h: Harness, effect: Effect.Effect<A, E, Env>) =>
  withSafeIntegers(h, effect).pipe(
    Effect.provide(Layer.fresh(layer(h))),
    Effect.scoped,
    Effect.provide(Reactivity.layer),
  );

/** Like `run`, but returns the `Exit`. */
export const runExit = <A, E>(h: Harness, effect: Effect.Effect<A, E, Env>) =>
  Effect.exit(withSafeIntegers(h, effect)).pipe(
    Effect.provide(Layer.fresh(layer(h))),
    Effect.scoped,
    Effect.provide(Reactivity.layer),
  );

/** Migrate `database` on the current connection and return a client for it. */
export const setup = <D extends Database.AnyDatabase>(h: Harness, database: D) =>
  Effect.gen(function* () {
    yield* h.migrator.apply(database);
    return yield* Client.make(database);
  });

/** A test's expectation about an outcome that did not hold. */
export class ExpectationError extends Schema.TaggedError<ExpectationError>(
  "integration/ExpectationError",
)("ExpectationError", { message: Schema.String }) {}

/** The failure of an effect, as a value (fails the test if it succeeds). */
export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flatMap((value) =>
      Effect.die(
        new ExpectationError({ message: `Expected a failure, got ${Formatter.format(value)}` }),
      ),
    ),
    Effect.flip,
  );

/** The effect's failure, which must carry `tag`; any other outcome is a defect. */
export const failureTagged = <A, E extends { readonly _tag: string }, R, K extends E["_tag"]>(
  effect: Effect.Effect<A, E, R>,
  tag: K,
): Effect.Effect<Extract<E, { readonly _tag: K }>, never, R> =>
  failure(effect).pipe(
    Effect.filterOrElse(
      (noInfer): noInfer is Extract<E, { readonly _tag: K }> => isTag<E, K>(noInfer, tag),
      (equalsWith) =>
        Effect.die(new ExpectationError({ message: `Expected a ${tag}, got ${equalsWith._tag}` })),
    ),
  );

const isTag = <E extends { readonly _tag: string }, K extends E["_tag"]>(
  value: E,
  tag: K,
): value is Extract<E, { readonly _tag: K }> => Predicate.isTagged(value, tag);

/** Raw rows from the current connection. */
export const rawQuery = <A extends object = MutableRow>(
  statement: string,
  params: ReadonlyArray<unknown> = [],
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(statement, params).withoutTransform);

/**
 * Rows with every `Option` replaced by its value or `null`, at any depth, to
 * compare values that don't depend on how nulls are typed.
 */
export const plain = (value: unknown): any => {
  if (Option.isOption(value)) return Option.isSome(value) ? plain(value.value) : null;
  if (globalThis.Array.isArray(value)) return value.map(plain);
  if (Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype)
    return Record.fromEntries(
      Record.toEntries(value).map(([key, innerValue]) => [key, plain(innerValue)]),
    );
  return value;
};

export const TIMEOUT = 60_000;

/**
 * Register a test. When one of `bugs` affects `h`, it is an expected
 * failure, labelled with the bug ids (see bugs.ts).
 */
export const register = <A, E>(
  h: Harness,
  name: string,
  body: () => Effect.Effect<A, E>,
  bugs?: ReadonlyArray<BugId>,
) => {
  const open = affecting(h, bugs);
  if (Array.isReadonlyArrayEmpty(open)) return it.live(name, body, TIMEOUT);
  // KNOWN_BUGS=show runs them as ordinary tests, to see how they fail.
  if (process.env.KNOWN_BUGS === "show")
    return it.live(`${name} [known bug ${open.join(", ")}]`, body, TIMEOUT);
  return it.live.fails(`${name} [known bug ${open.join(", ")}]`, body, TIMEOUT);
};

/** Register a test that runs `effect` on a fresh database from `h`. */
export const test = <A, E>(
  h: Harness,
  name: string,
  effect: () => Effect.Effect<A, E, Env>,
  bugs?: ReadonlyArray<BugId>,
) => register(h, name, () => run(h, effect()), bugs);

/** The innermost error a driver wrapped, read for its `message` and SQLSTATE `code`. */
export const rootCause = (
  cause: unknown,
): { readonly message: string; readonly code: Option.Option<string> } =>
  Predicate.hasProperty(cause, "cause") && Predicate.isObject(cause.cause)
    ? rootCause(cause.cause)
    : {
        message: Predicate.hasProperty(cause, "message") ? String(cause.message) : String(cause),
        code: Predicate.hasProperty(cause, "code")
          ? Option.liftPredicate(cause.code, Predicate.isString)
          : Option.none(),
      };
