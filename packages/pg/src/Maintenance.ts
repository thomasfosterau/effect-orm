/**
 * Postgres maintenance statements on declared tables and indexes.
 *
 *     yield* Maintenance.vacuum([posts], { analyze: true })
 *     yield* Maintenance.analyze([posts])
 *     yield* Maintenance.reindex(postsByAuthor, { concurrently: true })
 *     yield* Maintenance.cluster(posts, postsByAuthor)
 *
 * `VACUUM` and `REINDEX ... CONCURRENTLY` cannot run inside a transaction
 * block, so call them outside `db.transaction`. With no tables, `vacuum`
 * and `analyze` cover every table the role can. Materialized views refresh
 * with `MaterializedView.refresh`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import * as Array from "effect/Array";

type Maintenance = Effect.Effect<void, SqlError, SqlClient.SqlClient>;

const run = (statement: string): Maintenance =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql.unsafe(statement).withoutTransform),
  );

const tableName = (anyTable: Table.AnyTable) => {
  const tableMeta = Table.meta(anyTable);
  return Dialect.quoteQualified(
    Dialect.postgres,
    Option.fromUndefinedOr(tableMeta.namespace),
    tableMeta.sqlName,
  );
};

const objectName = (schemaObject: SchemaObject.SchemaObject) => {
  const definition = SchemaObject.get(schemaObject);
  return Dialect.quoteQualified(
    Dialect.postgres,
    Option.fromUndefinedOr(definition.namespace),
    definition.name,
  );
};

/** An index: a declared one (`Index.make`). */
type AnyIndex = SchemaObject.SchemaObject & { readonly name: string };

const flag = (sql: string, value?: boolean): ReadonlyArray<string> =>
  value === undefined ? [] : [`${sql} ${value ? "TRUE" : "FALSE"}`];

const optionList = (options: ReadonlyArray<string>) =>
  Array.isReadonlyArrayEmpty(options) ? "" : ` (${options.join(", ")})`;

export interface VacuumOptions {
  /** Rewrite the table into a new file, returning space to the OS (takes an exclusive lock). */
  readonly full?: boolean;
  /** Freeze every row's transaction id. */
  readonly freeze?: boolean;
  /** Update planner statistics afterwards. */
  readonly analyze?: boolean;
  readonly verbose?: boolean;
  /** Skip tables that are locked instead of waiting. */
  readonly skipLocked?: boolean;
  /** Whether to remove dead index entries: `auto` (the default), `on` or `off`. */
  readonly indexCleanup?: "auto" | "on" | "off";
  /** Truncate empty pages at the end of the table. */
  readonly truncate?: boolean;
  /** Workers for index vacuuming (not with `full`). */
  readonly parallel?: number;
}

/** `VACUUM (...) tables`: every table when `tables` is empty. Outside a transaction. */
export const vacuum = (
  tables: ReadonlyArray<Table.AnyTable> = [],
  options: VacuumOptions = {},
): Maintenance =>
  run(
    `VACUUM${optionList([
      ...flag("FULL", options.full),
      ...flag("FREEZE", options.freeze),
      ...flag("ANALYZE", options.analyze),
      ...flag("VERBOSE", options.verbose),
      ...flag("SKIP_LOCKED", options.skipLocked),
      ...flag("TRUNCATE", options.truncate),
      ...(options.indexCleanup === undefined
        ? []
        : [`INDEX_CLEANUP ${options.indexCleanup.toUpperCase()}`]),
      ...(options.parallel === undefined ? [] : [`PARALLEL ${Math.trunc(options.parallel)}`]),
    ])}${Array.isReadonlyArrayEmpty(tables) ? "" : ` ${tables.map(tableName).join(", ")}`}`,
  );

/** `ANALYZE (...) tables`: planner statistics; every table when `tables` is empty. */
export const analyze = (
  tables: ReadonlyArray<Table.AnyTable> = [],
  options: { readonly verbose?: boolean; readonly skipLocked?: boolean } = {},
): Maintenance =>
  run(
    `ANALYZE${optionList([
      ...flag("VERBOSE", options.verbose),
      ...flag("SKIP_LOCKED", options.skipLocked),
    ])}${Array.isReadonlyArrayEmpty(tables) ? "" : ` ${tables.map(tableName).join(", ")}`}`,
  );

/**
 * `REINDEX INDEX` for an index, `REINDEX TABLE` for a table (all its
 * indexes). `concurrently` rebuilds without blocking writes, outside a
 * transaction.
 */
export const reindex = (
  target: Table.AnyTable | AnyIndex,
  options: { readonly concurrently?: boolean; readonly verbose?: boolean } = {},
): Maintenance => {
  const isTable = Table.isTable(target);
  return run(
    `REINDEX${optionList(flag("VERBOSE", options.verbose))} ${isTable ? "TABLE" : "INDEX"}${
      options.concurrently ? " CONCURRENTLY" : ""
    } ${isTable ? tableName(target) : objectName(target)}`,
  );
};

/**
 * `CLUSTER table USING index`: rewrite the table in the index's order (an
 * exclusive lock). Without `index`, the one it was last clustered on.
 */
export const cluster = (
  table: Table.AnyTable,
  index?: AnyIndex,
  options: { readonly verbose?: boolean } = {},
): Maintenance =>
  run(
    `CLUSTER${options.verbose ? " VERBOSE" : ""} ${tableName(table)}${
      index === undefined ? "" : ` USING ${Dialect.postgres.quote(SchemaObject.get(index).name)}`
    }`,
  );
