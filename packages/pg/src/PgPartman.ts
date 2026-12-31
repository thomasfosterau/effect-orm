/**
 * pg_partman: partitions created ahead of time and dropped when they age
 * out, for tables partitioned by time or by number. Declare the table
 * partitioned (`Table.partitionBy`), then hand it to pg_partman:
 *
 *     const events = Table.partitionBy(
 *       Table.make("events", { id: Column.bigint(), at: Column.timestamp(), kind: Column.text() },
 *         (t) => [Constraint.primaryKey(t.id, t.at)]),
 *       "range",
 *       [(t) => t.at],
 *     )
 *     const eventsDaily = PgPartman.parent(events, events.at, "1 day", {
 *       premake: 7,
 *       retention: "90 days",
 *     })
 *     const app = Database.make("app", PgPartman.extension, events, eventsDaily)
 *
 * The migrator calls `partman.create_parent` after creating the table, and
 * updates its configuration (premake, retention...) in place. Partitions are
 * then made and dropped by maintenance: `PgPartman.runMaintenance`, a
 * `PgCron.job` calling it, or the `pg_partman_bgw` background worker
 * (enabled on the cluster, on PlanetScale from the dashboard or API).
 *
 * `PgPartman.extension` installs into the `partman` schema, as pg_partman's
 * documentation does; the functions here call it there.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Migration, Requirement, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Extension from "./Extension.ts";
import { partitioning } from "./Table.ts";
import { numericLiteral } from "@thomasfosterau/effect-orm/internal/numeric";

const pg = Dialect.postgres;
const lit = (value: string) => pg.literal(value);

/** The `pg_partman` extension, in the `partman` schema. */
export const extension: Extension.Extension<"pg_partman"> = Extension.make("pg_partman", {
  schema: "partman",
});

/** A Postgres interval (`"1 day"`, `"1 month"`) for time, or a number for integer keys. */
export type Interval = string | number;

export interface ParentOptions {
  /** Partitions to keep made ahead of the current one (4 by default). */
  readonly premake?: number;
  /** Where the first partition starts (now, less `premake` intervals, by default). */
  readonly startPartition?: string;
  /** Keep a DEFAULT partition for rows no partition covers (default `true`). */
  readonly defaultTable?: boolean;
  /**
   * Whether `run_maintenance()` with no table maintains this one: `"on"`
   * (default), `"off"`, or `"stop"`.
   */
  readonly automaticMaintenance?: "on" | "off" | "stop";
  /** Drop (or detach) partitions older than this: an interval, or a number for integer keys. */
  readonly retention?: Interval;
  /** With `retention`: detach old partitions instead of dropping them (default `false`). */
  readonly retentionKeepTable?: boolean;
  /** With `retention`: keep the indexes of detached partitions (default `true`). */
  readonly retentionKeepIndex?: boolean;
  /** Keep making partitions ahead even when no new rows arrive (default `false`). */
  readonly infiniteTimePartitions?: boolean;
  /** Truncate partition boundaries to this interval (`"1 week"`), e.g. to start weeks on Mondays. */
  readonly dateTruncInterval?: string;
}

export interface ParentDefinition {
  readonly table: string;
  readonly namespace?: string;
  readonly control: string;
  readonly interval: string;
  readonly schema: string;
  readonly premake?: number;
  readonly startPartition?: string;
  readonly defaultTable?: false;
  readonly automaticMaintenance?: "off" | "stop";
  readonly retention?: string;
  readonly retentionKeepTable?: true;
  readonly retentionKeepIndex?: false;
  readonly infiniteTimePartitions?: true;
  readonly dateTruncInterval?: string;
}

export interface Parent extends Requirement.Requires<"pg_partman">, SchemaObject.SchemaObject {
  readonly table: Table.AnyTable;
}

/**
 * Manage `table`'s partitions with pg_partman: one per `interval` of the
 * `control` column (the table's range partition key).
 */
export const parent = <T extends Table.AnyTable>(
  table: T,
  control: Expr<unknown, Table.Scope<T>>,
  interval: Interval,
  options: ParentOptions = {},
): Parent => {
  const metaResult = Table.meta(table);
  const method = Option.map(partitioning(table), (partitionBy) => partitionBy.method);
  if (!Option.contains(method, "RANGE") && !Option.contains(method, "LIST")) {
    throw new DeclarationError({
      message: `PgPartman.parent(${metaResult.sqlName}): declare the table partitioned first (Table.partitionBy(table, "range", [...]))`,
    });
  }
  if (control.node._tag !== "Column") {
    throw new DeclarationError({
      message: `PgPartman.parent(${metaResult.sqlName}): the control must be a column`,
    });
  }
  const controlName = control.node.name;
  return Requirement.needing<"pg_partman">()(
    SchemaObject.make(
      {
        kind: "partmanParent",
        name: metaResult.sqlName,
        ...definedKeys({ namespace: metaResult.namespace }),
        snapshot: (ctx) => {
          return {
            dependsOn: [ctx.keyOf(table), ctx.keyOf(extension)],
            definition: {
              table: metaResult.sqlName,
              ...definedKeys({ namespace: metaResult.namespace }),
              control: controlName,
              interval: String(interval),
              schema: "partman",
              ...definedKeys({ premake: options.premake, startPartition: options.startPartition }),
              ...definedKeys({
                defaultTable: options.defaultTable === false ? (false as const) : undefined,
              }),
              ...definedKeys({
                automaticMaintenance:
                  options.automaticMaintenance !== undefined &&
                  options.automaticMaintenance !== "on"
                    ? options.automaticMaintenance
                    : undefined,
              }),
              ...definedKeys({
                retention: options.retention !== undefined ? String(options.retention) : undefined,
              }),
              ...definedKeys({
                retentionKeepTable: options.retentionKeepTable ? (true as const) : undefined,
              }),
              ...definedKeys({
                retentionKeepIndex:
                  options.retentionKeepIndex === false ? (false as const) : undefined,
              }),
              ...definedKeys({
                infiniteTimePartitions: options.infiniteTimePartitions
                  ? (true as const)
                  : undefined,
              }),
              ...definedKeys({ dateTruncInterval: options.dateTruncInterval }),
            } satisfies ParentDefinition,
          };
        },
      },
      { table },
    ),
  );
};

/**
 * `schema.table`, as pg_partman names a parent in `part_config`, as SQL: a
 * table declared without a schema is the one in the current schema.
 */
const nameSql = (table: string, namespace?: string) =>
  namespace === undefined
    ? `current_schema() || ${lit(`.${table}`)}`
    : lit(`${namespace}.${table}`);

const parentName = (parentDefinition: ParentDefinition) =>
  nameSql(parentDefinition.table, parentDefinition.namespace);

/** The `part_config` settings a definition gives, all of them, for an UPDATE. */
const configSet = (parentDefinition: ParentDefinition): string =>
  [
    `premake = ${numericLiteral(parentDefinition.premake ?? 4)}`,
    `automatic_maintenance = ${lit(parentDefinition.automaticMaintenance ?? "on")}`,
    `retention = ${parentDefinition.retention === undefined ? "NULL" : lit(parentDefinition.retention)}`,
    `retention_keep_table = ${parentDefinition.retentionKeepTable ? "true" : "false"}`,
    `retention_keep_index = ${parentDefinition.retentionKeepIndex === false ? "false" : "true"}`,
    `infinite_time_partitions = ${parentDefinition.infiniteTimePartitions ? "true" : "false"}`,
  ].join(", ");

const configTable = (parentDefinition: ParentDefinition) =>
  `${pg.quote(parentDefinition.schema)}.part_config`;

const createParent = (parentDefinition: ParentDefinition): Array<string> => {
  const args = [
    `p_parent_table => ${parentName(parentDefinition)}`,
    `p_control => ${lit(parentDefinition.control)}`,
    `p_interval => ${lit(parentDefinition.interval)}`,
    ...(parentDefinition.premake !== undefined
      ? [`p_premake => ${numericLiteral(parentDefinition.premake)}`]
      : []),
    ...(parentDefinition.startPartition !== undefined
      ? [`p_start_partition => ${lit(parentDefinition.startPartition)}`]
      : []),
    ...(parentDefinition.defaultTable === false ? [`p_default_table => false`] : []),
    ...(parentDefinition.automaticMaintenance !== undefined
      ? [`p_automatic_maintenance => ${lit(parentDefinition.automaticMaintenance)}`]
      : []),
    ...(parentDefinition.dateTruncInterval !== undefined
      ? [`p_date_trunc_interval => ${lit(parentDefinition.dateTruncInterval)}`]
      : []),
  ];
  const needsConfig =
    parentDefinition.retention !== undefined ||
    parentDefinition.retentionKeepTable !== undefined ||
    parentDefinition.retentionKeepIndex !== undefined ||
    parentDefinition.infiniteTimePartitions !== undefined;
  return [
    `SELECT ${pg.quote(parentDefinition.schema)}.create_parent(${args.join(", ")})`,
    ...(needsConfig
      ? [
          `UPDATE ${configTable(parentDefinition)} SET ${configSet(parentDefinition)} WHERE parent_table = ${parentName(parentDefinition)}`,
        ]
      : []),
  ];
};

/** The migrator's renderer for `partmanParent` objects. */
export const kinds = {
  partmanParent: Migration.kind<ParentDefinition>({
    create: (options) => createParent(options.definition),
    // Stops managing the table; its partitions stay (dropping the table drops them).
    drop: (options) => {
      const definition = options.definition;
      return [
        `DELETE FROM ${configTable(definition)} WHERE parent_table = ${parentName(definition)}`,
      ];
    },
    replace: (before, after) => {
      const firstDefinition = before.definition;
      const secondDefinition = after.definition;
      if (
        secondDefinition.control !== firstDefinition.control ||
        secondDefinition.interval !== firstDefinition.interval ||
        secondDefinition.defaultTable !== firstDefinition.defaultTable ||
        secondDefinition.schema !== firstDefinition.schema
      ) {
        return Migration.unsupported(
          `PgPartman parent ${after.name}: changing the control column, interval or default partition needs a hand-written migration (see partman.partition_gap_fill and the pg_partman docs)`,
        );
      }
      return Option.some([
        `UPDATE ${configTable(secondDefinition)} SET ${configSet(secondDefinition)} WHERE parent_table = ${parentName(secondDefinition)}`,
      ]);
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

const qualified = (table: Table.AnyTable) => {
  const tableMeta = Table.meta(table);
  return nameSql(tableMeta.sqlName, tableMeta.namespace);
};

/**
 * `partman.run_maintenance()`: make partitions ahead and apply retention,
 * for one table or every one with automatic maintenance on. Run it from a
 * scheduler (or a `PgCron.job`) unless the background worker does.
 */
export const runMaintenance = (
  table?: Table.AnyTable,
  options: { readonly analyze?: boolean } = {},
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql.unsafe(
        table === undefined
          ? `SELECT partman.run_maintenance(p_analyze => ${options.analyze ? "true" : "false"})`
          : `SELECT partman.run_maintenance(${qualified(table)}, p_analyze => ${options.analyze ? "true" : "false"})`,
      ),
    ),
  );

/** The SQL of `run_maintenance`, as a `PgCron.job` command. */
export const maintenanceCommand = (table?: Table.AnyTable): string =>
  table === undefined
    ? `SELECT partman.run_maintenance()`
    : `SELECT partman.run_maintenance(${qualified(table)})`;

/** The table's partitions, oldest first (`partman.show_partitions`), as `schema.name`. */
export const partitions = (
  table: Table.AnyTable,
): Effect.Effect<ReadonlyArray<string>, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ partition_schemaname: string; partition_tablename: string }>(
        `SELECT partition_schemaname, partition_tablename FROM partman.show_partitions(${qualified(table)})`,
      )
      .pipe(
        Effect.map((rows) =>
          rows.map((row) => `${row.partition_schemaname}.${row.partition_tablename}`),
        ),
      ),
  );

/**
 * Move rows that landed in the DEFAULT partition into proper partitions
 * (`partman.partition_data_time` / `_id`), `batches` intervals at a time.
 * Returns the rows moved.
 */
export const partitionData = (
  table: Table.AnyTable,
  options: { readonly kind: "time" | "id"; readonly batches?: number },
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ moved: SqlNullable<number | string | bigint> }>(
        `SELECT partman.partition_data_${options.kind}(${qualified(table)}, p_batch_count => ${numericLiteral(options.batches ?? 1)}) AS moved`,
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.moved ?? 0))),
  );
