/**
 * pg_cron: jobs that run SQL on a schedule, declared with the schema and
 * kept in step by the migrator.
 *
 *     const purge = PgCron.job("purge-sessions", "0 3 * * *",
 *       "DELETE FROM sessions WHERE expires_at < now()")
 *     const rollup = PgCron.job("refresh-stats", "*\/5 * * * *", refreshStats({}), {
 *       dependsOn: [refreshStats],   // a declared Function, called as SELECT refresh_stats()
 *     })
 *
 *     const app = Database.make("app", PgCron.extension, sessions, purge, rollup)
 *
 * A job is identified by its name: changing its schedule or command
 * reschedules it in place (its run history stays), and removing it
 * unschedules it. Read jobs and runs with `PgCron.jobs`, `PgCron.runs` or
 * the `PgCron.jobTable` / `PgCron.runTable` tables.
 *
 * pg_cron is loaded at server start (`shared_preload_libraries`) and its
 * extension can only be created in the database named by
 * `cron.database_name` (`postgres` by default). On PlanetScale, enable it on
 * the cluster first (see `ClusterExtensions` in the PlanetScale package).
 * To run a job in another database, set `database`.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Array from "effect/Array";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Migration, type Requirement, SchemaObject } from "@thomasfosterau/effect-orm";
import { type Expr, isExpr } from "@thomasfosterau/effect-orm/Expr";
import * as Column from "./Column.ts";
import * as Extension from "./Extension.ts";
import * as PgTable from "./Table.ts";
import * as Predicate from "effect/Predicate";

const pg = Dialect.postgres;
const lit = (v: string) => pg.literal(v);

/** The `pg_cron` extension. Its objects live in the `cron` schema. */
export const extension: Extension.Extension<"pg_cron"> = Extension.make("pg_cron");

/**
 * When a job runs: a cron expression (`"30 3 * * 6"`; day of month `$` is
 * the last day), `"N seconds"` for every 1 to 59 seconds, or `@hourly`,
 * `@daily`... Times are in `cron.timezone` (GMT by default).
 */
export type Schedule = string;

export interface JobOptions {
  /** Run the job in another database of the server (`cron.schedule_in_database`). */
  readonly database?: string;
  /** Run it as this role (with `database`); the scheduling role by default. */
  readonly username?: string;
  /** `false` keeps the job without running it. */
  readonly active?: boolean;
  /** Objects the command uses (functions, tables...), so it is scheduled after them. */
  readonly dependsOn?: ReadonlyArray<object>;
}

export interface JobDefinition {
  readonly schedule: string;
  readonly command: string;
  readonly database?: string;
  readonly username?: string;
  readonly active?: false;
}

export interface Job<Name extends string = string>
  extends Requirement.Requires<"pg_cron">, SchemaObject.SchemaObject {
  readonly name: Name;
  readonly schedule: Schedule;
  readonly command: string;
}

const checkSchedule = (name: string, schedule: string) => {
  const s = schedule.trim();
  const fields = s.split(/\s+/).length;
  if (!(fields === 5 || /^\d+ seconds?$/.test(s) || /^@\w+$/.test(s))) {
    throw new DeclarationError({
      message: `Cron job ${name}: "${schedule}" is not a cron schedule`,
    });
  }
};

/** The SQL of a command: a statement, or an expression run as `SELECT <expr>`. */
const commandSql = (command: string | Expr<unknown, string>): string => {
  if (!isExpr(command)) return command;
  return `SELECT ${new Dialect.Compiler(pg, true).node(command.node)}`;
};

/**
 * A job: run `command` (SQL, or an expression such as a declared function's
 * call, run as `SELECT ...`) on `schedule`.
 */
export const job = <const Name extends string>(
  name: Name,
  schedule: Schedule,
  command: string | Expr<unknown, string>,
  options: JobOptions = {},
): Job<Name> => {
  checkSchedule(name, schedule);
  const sql = commandSql(command);
  // SAFETY: the schema object is the cron job, as its declared type states.
  return SchemaObject.make(
    {
      kind: "cronJob",
      name,
      snapshot: (ctx) => ({
        dependsOn: [...(options.dependsOn ?? []), extension].map(ctx.keyOf),
        definition: {
          schedule,
          command: sql,
          ...definedKeys({
            database: options.database,
            username: options.username,
            active: options.active === false ? (false as const) : undefined,
          }),
        } satisfies JobDefinition,
      }),
    },
    { name, schedule, command: sql },
  ) as Job<Name>;
};

const jobId = (name: string) => `(SELECT jobid FROM cron.job WHERE jobname = ${lit(name)})`;

const scheduleSql = (name: string, d: JobDefinition): globalThis.Array<string> => {
  const schedule =
    d.database !== undefined
      ? `SELECT cron.schedule_in_database(${lit(name)}, ${lit(d.schedule)}, ${lit(d.command)}, ${lit(d.database)}${d.username !== undefined ? `, ${lit(d.username)}` : ""})`
      : `SELECT cron.schedule(${lit(name)}, ${lit(d.schedule)}, ${lit(d.command)})`;
  return d.active === false
    ? [schedule, `SELECT cron.alter_job(${jobId(name)}, active => false)`]
    : [schedule];
};

/** The migrator's renderer for `cronJob` objects. */
export const kinds = {
  cronJob: Migration.kind<JobDefinition>({
    create: (o) => scheduleSql(o.name, o.definition),
    drop: (o) => [`SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = ${lit(o.name)}`],
    // Scheduling a name again updates that job, keeping its id and history.
    replace: (before, after) => {
      const b = before.definition;
      const a = after.definition;
      if (a.database !== b.database || a.username !== b.username) return Option.none();
      const out = scheduleSql(after.name, a);
      return Option.some(
        b.active === false && a.active !== false
          ? [...out, `SELECT cron.alter_job(${jobId(after.name)}, active => true)`]
          : out,
      );
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;

// ---------------------------------------------------------------------------
// Reading jobs and runs
// ---------------------------------------------------------------------------

/** `cron.job`, to query. Never declare it in a database: pg_cron owns it. */
export const jobTable = PgTable.makeIn("cron")("job", {
  jobid: Column.bigint({ mode: "number" }).primaryKey(),
  schedule: Column.text(),
  command: Column.text(),
  nodename: Column.text(),
  nodeport: Column.integer(),
  database: Column.text(),
  username: Column.text(),
  active: Column.boolean(),
  jobname: Column.text().nullable(),
});

/** `cron.job_run_details`, to query: one row per run, while `cron.log_run` is on. */
export const runTable = PgTable.makeIn("cron")("job_run_details", {
  jobid: Column.bigint({ mode: "number" }).nullable(),
  runid: Column.bigint({ mode: "number" }).primaryKey(),
  job_pid: Column.integer().nullable(),
  database: Column.text().nullable(),
  username: Column.text().nullable(),
  command: Column.text().nullable(),
  /** `starting`, `running`, `sending`, `connecting`, `succeeded` or `failed`. */
  status: Column.text().nullable(),
  return_message: Column.text().nullable(),
  start_time: Column.timestamp().nullable(),
  end_time: Column.timestamp().nullable(),
});

const JobRow = Schema.Struct({
  jobid: Schema.Union([Schema.Int, Schema.FiniteFromString, Schema.BigInt]),
  jobname: Schema.OptionFromNullOr(Schema.String),
  schedule: Schema.String,
  command: Schema.String,
  database: Schema.String,
  username: Schema.String,
  active: Schema.Boolean,
});

export interface JobInfo {
  readonly id: number;
  readonly name: Option.Option<string>;
  readonly schedule: string;
  readonly command: string;
  readonly database: string;
  readonly username: string;
  readonly active: boolean;
}

/** The jobs scheduled, by name. */
export const jobs: Effect.Effect<
  ReadonlyArray<JobInfo>,
  SqlError | Schema.SchemaError,
  SqlClient.SqlClient
> = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql`SELECT jobid, jobname, schedule, command, database, username, active FROM cron.job ORDER BY jobname, jobid`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(JobRow))),
    Effect.map((rows) =>
      rows.map((r) => ({
        id: Number(r.jobid),
        name: r.jobname,
        schedule: r.schedule,
        command: r.command,
        database: r.database,
        username: r.username,
        active: r.active,
      })),
    ),
  ),
);

export interface RunInfo {
  readonly runId: number;
  readonly status: Option.Option<string>;
  readonly message: Option.Option<string>;
  readonly start: Option.Option<Date>;
  readonly end: Option.Option<Date>;
}

/** A driver's timestamp (a `Date`, or text from PGlite) as a `Date`. */
const toDate = (t: Date | string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(t));

/** A job's latest runs, newest first. */
export const runs = (
  jobRef: Job | string,
  options: { readonly limit?: number } = {},
): Effect.Effect<ReadonlyArray<RunInfo>, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{
      runid: number | string | bigint;
      status: SqlNullable<string>;
      return_message: SqlNullable<string>;
      start_time: SqlNullable<Date | string>;
      end_time: SqlNullable<Date | string>;
    }>`SELECT d.runid, d.status, d.return_message, d.start_time, d.end_time
      FROM cron.job_run_details d JOIN cron.job j ON j.jobid = d.jobid
      WHERE j.jobname = ${Predicate.isString(jobRef) ? jobRef : jobRef.name}
      ORDER BY d.runid DESC LIMIT ${options.limit ?? 20}`.pipe(
      Effect.map((rows) =>
        rows.map((r) => ({
          runId: Number(r.runid),
          status: Option.fromNullOr(r.status),
          message: Option.fromNullOr(r.return_message),
          start: Option.map(Option.fromNullOr(r.start_time), toDate),
          end: Option.map(Option.fromNullOr(r.end_time), toDate),
        })),
      ),
    ),
  );

/** Schedule a job now, outside migrations (`cron.schedule`). Returns its id. */
export const schedule = (
  name: string,
  cron: Schedule,
  command: string | Expr<unknown, string>,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{
      id: number | string | bigint;
    }>`SELECT cron.schedule(${name}, ${cron}, ${commandSql(command)}) AS id`.pipe(
      Effect.map((rows) => Number(Array.getUnsafe(rows, 0).id)),
    ),
  );

/** Unschedule a job by name. Succeeds with `false` when there was none. */
export const unschedule = (name: string): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{
      removed: boolean;
    }>`SELECT cron.unschedule(jobid) AS removed FROM cron.job WHERE jobname = ${name}`.pipe(
      Effect.map((rows) => rows.some((r) => r.removed)),
    ),
  );
