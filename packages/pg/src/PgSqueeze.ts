/**
 * pg_squeeze: remove table bloat without the long exclusive lock of
 * `VACUUM FULL` or `CLUSTER`. Register tables to squeeze on a schedule with
 * the schema, or squeeze one now:
 *
 *     const squeezeEvents = PgSqueeze.schedule(events, { hours: [3], minutes: [30] }, {
 *       freeSpaceExtra: 30,
 *     })
 *     const app = Database.make("app", PgSqueeze.extension, events, squeezeEvents)
 *
 *     yield* PgSqueeze.squeezeTable(events)
 *
 * A scheduled table is a row in `squeeze.tables`, kept in step by the
 * migrator. The scheduler runs in pg_squeeze's background worker
 * (`squeeze.worker_autostart`, or `PgSqueeze.startWorker`). Squeezing
 * needs `wal_level = logical` and a primary key or replica identity.
 *
 * pg_squeeze is loaded at server start: on PlanetScale, enable it on the
 * cluster first. Only PlanetScale's default role may start a squeeze.
 */
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  Dialect,
  Migration,
  type Requirement,
  SchemaObject,
  Table,
} from "@thomasfosterau/effect-orm";
import * as Extension from "./Extension.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import { numericLiteral } from "@thomasfosterau/effect-orm/internal/numeric";

const pg = Dialect.postgres;
const lit = (value: string) => pg.literal(value);

/** The `pg_squeeze` extension. Its objects live in the `squeeze` schema. */
export const extension: Extension.Extension<"pg_squeeze"> = Extension.make("pg_squeeze");

/**
 * When to check a table, as cron does: each field lists the values that
 * match, and a field left out matches any. Days of week run 0 (Sunday) to 6.
 */
export interface Schedule {
  readonly minutes?: ReadonlyArray<number>;
  readonly hours?: ReadonlyArray<number>;
  readonly daysOfMonth?: ReadonlyArray<number>;
  readonly months?: ReadonlyArray<number>;
  readonly daysOfWeek?: ReadonlyArray<number>;
}

export interface ScheduleOptions {
  /** Squeeze when free space exceeds the fillfactor's by this percentage (50 by default). */
  readonly freeSpaceExtra?: number;
  /** Skip tables smaller than this many megabytes (8 by default). */
  readonly minSize?: number;
  /** Skip a table vacuumed within this interval (`"1 hour"` by default). */
  readonly vacuumMaxAge?: string;
  /** Retries after a failure (0 by default). */
  readonly maxRetry?: number;
  /** Don't ANALYZE after squeezing. */
  readonly skipAnalyze?: boolean;
  /** Order the rows by this index while rewriting (as CLUSTER does). */
  readonly clusteringIndex?: { readonly name: string } | string;
}

export interface ScheduledDefinition {
  /** Unset: the current schema. */
  readonly tabschema?: string;
  readonly tabname: string;
  readonly schedule: Schedule;
  readonly freeSpaceExtra?: number;
  readonly minSize?: number;
  readonly vacuumMaxAge?: string;
  readonly maxRetry?: number;
  readonly skipAnalyze?: true;
  readonly clusteringIndex?: string;
}

export interface Scheduled extends Requirement.Requires<"pg_squeeze">, SchemaObject.SchemaObject {
  readonly table: Table.AnyTable;
}

const range = (name: string, min: number, max: number, values?: ReadonlyArray<number>) => {
  Array.forEach(values ?? [], (value) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new DeclarationError({
        message: `PgSqueeze schedule: ${name} must be whole numbers from ${min} to ${max}`,
      });
    }
  });
};

/** Squeeze `table` when it is bloated, checked on `schedule`. */
export const schedule = (
  table: Table.AnyTable,
  when: Schedule,
  options: ScheduleOptions = {},
): Scheduled => {
  range("minutes", 0, 59, when.minutes);
  range("hours", 0, 23, when.hours);
  range("daysOfMonth", 1, 31, when.daysOfMonth);
  range("months", 1, 12, when.months);
  range("daysOfWeek", 0, 7, when.daysOfWeek);
  const tableMeta = Table.meta(table);
  const index = options.clusteringIndex;
  // SAFETY: the schema object is the squeeze registration, as its declared type states.
  return SchemaObject.make(
    {
      kind: "squeezeTable",
      name: tableMeta.sqlName,
      ...definedKeys({ namespace: tableMeta.namespace }),
      snapshot: (ctx) => ({
        dependsOn: [
          ctx.keyOf(table),
          ctx.keyOf(extension),
          ...(index !== undefined && !Predicate.isString(index) ? [ctx.keyOf(index)] : []),
        ],
        definition: {
          ...definedKeys({ tabschema: tableMeta.namespace }),
          tabname: tableMeta.sqlName,
          schedule: when,
          ...definedKeys({
            freeSpaceExtra: options.freeSpaceExtra,
            minSize: options.minSize,
            vacuumMaxAge: options.vacuumMaxAge,
            maxRetry: options.maxRetry,
            skipAnalyze: options.skipAnalyze ? (true as const) : undefined,
          }),
          ...definedKeys({
            clusteringIndex:
              index !== undefined ? (Predicate.isString(index) ? index : index.name) : undefined,
          }),
        } satisfies ScheduledDefinition,
      }),
    },
    { table },
  ) as Scheduled;
};

const schemaSql = (scheduledDefinition: ScheduledDefinition) =>
  scheduledDefinition.tabschema === undefined
    ? "current_schema()"
    : lit(scheduledDefinition.tabschema);

const ints = (values?: ReadonlyArray<number>) =>
  values === undefined || Array.isReadonlyArrayEmpty(values)
    ? "NULL"
    : `'{${values.map(Number).join(",")}}'`;

const scheduleValue = (state: Schedule) =>
  `ROW(${ints(state.minutes)}, ${ints(state.hours)}, ${ints(state.daysOfMonth)}, ${ints(state.months)}, ${ints(state.daysOfWeek)})::squeeze.schedule`;

const insert = (scheduledDefinition: ScheduledDefinition): string => {
  const columns: globalThis.Array<[string, string]> = [
    ["tabschema", schemaSql(scheduledDefinition)],
    ["tabname", lit(scheduledDefinition.tabname)],
    ["schedule", scheduleValue(scheduledDefinition.schedule)],
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.freeSpaceExtra !== undefined
      ? [
          ["free_space_extra", numericLiteral(scheduledDefinition.freeSpaceExtra)] as [
            string,
            string,
          ],
        ]
      : []),
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.minSize !== undefined
      ? [["min_size", numericLiteral(scheduledDefinition.minSize)] as [string, string]]
      : []),
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.vacuumMaxAge !== undefined
      ? [
          ["vacuum_max_age", `${lit(scheduledDefinition.vacuumMaxAge)}::interval`] as [
            string,
            string,
          ],
        ]
      : []),
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.maxRetry !== undefined
      ? [["max_retry", numericLiteral(scheduledDefinition.maxRetry)] as [string, string]]
      : []),
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.skipAnalyze ? [["skip_analyze", "true"] as [string, string]] : []),
    // SAFETY: a pair of a parameter's name and its SQL.
    ...(scheduledDefinition.clusteringIndex !== undefined
      ? [["clustering_index", lit(scheduledDefinition.clusteringIndex)] as [string, string]]
      : []),
  ];
  return `INSERT INTO squeeze.tables (${columns.map((column) => column[0]).join(", ")}) VALUES (${columns.map((column) => column[1]).join(", ")})`;
};

const remove = (scheduledDefinition: ScheduledDefinition): string =>
  `DELETE FROM squeeze.tables WHERE tabschema = ${schemaSql(scheduledDefinition)} AND tabname = ${lit(scheduledDefinition.tabname)}`;

/** The migrator's renderer for `squeezeTable` objects. */
export const kinds = {
  squeezeTable: Migration.kind<ScheduledDefinition>({
    create: (options) => [insert(options.definition)],
    drop: (options) => [remove(options.definition)],
    replace: (before, after) => Option.some([remove(before.definition), insert(after.definition)]),
  }),
} satisfies Record<string, Migration.KindRenderer>;

/**
 * Squeeze a table now (`squeeze.squeeze_table`): rewrite it without bloat,
 * holding an exclusive lock only briefly at the end.
 */
export const squeezeTable = (
  table: Table.AnyTable,
  options: { readonly clusteringIndex?: { readonly name: string } | string } = {},
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const tableMeta = Table.meta(table);
    const index = options.clusteringIndex;
    return Effect.asVoid(
      sql`SELECT squeeze.squeeze_table(${tableMeta.namespace === undefined ? sql`current_schema()` : sql`${tableMeta.namespace}`}, ${tableMeta.sqlName}${
        index === undefined ? sql`` : sql`, ${Predicate.isString(index) ? index : index.name}`
      })`,
    );
  });

/** Start the background worker that processes scheduled squeezes for this database. */
export const startWorker: Effect.Effect<void, SqlError, SqlClient.SqlClient> = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => Effect.asVoid(sql`SELECT squeeze.start_worker()`),
);

/** Stop this database's squeeze workers. */
export const stopWorker: Effect.Effect<void, SqlError, SqlClient.SqlClient> = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => Effect.asVoid(sql`SELECT squeeze.stop_worker()`),
);

/** Squeezes that failed, newest first (`squeeze.errors`). */
export const errors = (
  options: { readonly limit?: number } = {},
): Effect.Effect<
  ReadonlyArray<{
    readonly table: string;
    readonly occurred: Date;
    readonly message: string;
  }>,
  SqlError,
  SqlClient.SqlClient
> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ tabschema: string; tabname: string; occurred: Date | string; err_msg: string }>`
      SELECT tabschema, tabname, occurred, err_msg FROM squeeze.errors
      ORDER BY occurred DESC LIMIT ${options.limit ?? 20}`.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          table: `${row.tabschema}.${row.tabname}`,
          occurred: DateTime.toDateUtc(DateTime.makeUnsafe(row.occurred)),
          message: row.err_msg,
        })),
      ),
    ),
  );
