/**
 * wal2json: read row changes from a logical replication slot as JSON.
 * wal2json is an output plugin, not an extension: nothing is created in
 * the database, so there is no `extension` value to pass to
 * `Database.make`. The server needs `wal_level = logical`.
 *
 *     yield* Wal2json.createSlot("app_changes")
 *     const changes = yield* Wal2json.changes("app_changes", { tables: [orders] })
 *     for (const change of changes) {
 *       if (change.action === "I") console.log(Wal2json.row(change))
 *     }
 *
 * Changes use wal2json's format version 2: one record per change, with
 * `B`/`C` records around each transaction when `transactions` is on.
 * `changes` consumes what it returns; `peek` leaves it in the slot.
 *
 * A slot holds back WAL until it is read, so drop slots you no longer read.
 * On PlanetScale, logical replication slots count against the cluster's
 * `max_replication_slots`.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Table } from "@thomasfosterau/effect-orm";
import * as P from "effect/Predicate";
import * as R from "effect/Record";

/** The output plugin's name, as `pg_create_logical_replication_slot` takes it. */
export const plugin = "wal2json";

/** One column of a changed row. */
export interface Column {
  readonly name: string;
  /** The column's type, such as `integer` or `character varying(30)`. */
  readonly type?: string;
  /** The value: numbers and booleans as JSON, everything else as text. */
  readonly value: unknown;
}

export interface Begin {
  readonly action: "B";
  readonly xid?: number;
  readonly timestamp?: string;
}

export interface Commit {
  readonly action: "C";
  readonly xid?: number;
  readonly timestamp?: string;
}

interface RowChange {
  readonly schema: string;
  readonly table: string;
  readonly xid?: number;
  readonly timestamp?: string;
  /** The primary key's columns, with `includePk`. */
  readonly pk?: ReadonlyArray<{ readonly name: string; readonly type: string }>;
}

export interface Insert extends RowChange {
  readonly action: "I";
  readonly columns: ReadonlyArray<Column>;
}

export interface Update extends RowChange {
  readonly action: "U";
  readonly columns: ReadonlyArray<Column>;
  /** The old row's replica identity (its primary key, by default). */
  readonly identity?: ReadonlyArray<Column>;
}

export interface Delete extends RowChange {
  readonly action: "D";
  readonly identity: ReadonlyArray<Column>;
}

export interface Truncate extends RowChange {
  readonly action: "T";
}

/** A message written with `pg_logical_emit_message`. */
export interface Message {
  readonly action: "M";
  readonly transactional: boolean;
  readonly prefix: string;
  readonly content: string;
}

export type Change = Begin | Commit | Insert | Update | Delete | Truncate | Message;

export type Action = "insert" | "update" | "delete" | "truncate";

export interface Options {
  /** Only changes to these tables (wal2json's `add-tables`). */
  readonly tables?: ReadonlyArray<Table.AnyTable | string>;
  /** Leave out changes to these tables (`filter-tables`). */
  readonly excludeTables?: ReadonlyArray<Table.AnyTable | string>;
  /** Only these kinds of change (`actions`). All by default. */
  readonly actions?: ReadonlyArray<Action>;
  /** Emit `B`/`C` records around each transaction (true by default). */
  readonly transactions?: boolean;
  /** Add the transaction id to each record. */
  readonly includeXids?: boolean;
  /** Add the commit time to each record. */
  readonly includeTimestamp?: boolean;
  /** Add each column's type (true by default). */
  readonly includeTypes?: boolean;
  /** Add primary key columns as `pk`. */
  readonly includePk?: boolean;
  /** Report a partition's changes under its root table. */
  readonly partitionRoot?: boolean;
  /** Only messages with these prefixes (`add-msg-prefixes`). */
  readonly messagePrefixes?: ReadonlyArray<string>;
  /** Stop after this many changes (the upto_nchanges argument). */
  readonly limit?: number;
}

const escapeName = (name: string) => name.replace(/[\s',.*\\]/g, (c) => `\\${c}`);

const tableName = (table: Table.AnyTable | string): string => {
  if (P.isString(table)) return table;
  const m = Table.meta(table);
  // A table declared without a schema: that table in any schema.
  return `${m.namespace === undefined ? "*" : escapeName(m.namespace)}.${escapeName(m.sqlName)}`;
};

/** The plugin options for `pg_logical_slot_get_changes`, as name/value pairs. */
export const pluginOptions = (options: Options = {}): ReadonlyArray<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = [["format-version", "2"]];
  const flag = (name: string, value: boolean | undefined) => {
    if (value !== undefined) out.push([name, value ? "true" : "false"]);
  };
  if (options.tables !== undefined)
    out.push(["add-tables", options.tables.map(tableName).join(",")]);
  if (options.excludeTables !== undefined) {
    out.push(["filter-tables", options.excludeTables.map(tableName).join(",")]);
  }
  if (options.actions !== undefined) out.push(["actions", options.actions.join(",")]);
  flag("include-transaction", options.transactions);
  flag("include-xids", options.includeXids);
  flag("include-timestamp", options.includeTimestamp);
  flag("include-types", options.includeTypes);
  flag("include-pk", options.includePk);
  flag("partition-root", options.partitionRoot);
  if (options.messagePrefixes !== undefined) {
    out.push(["add-msg-prefixes", options.messagePrefixes.map(escapeName).join(",")]);
  }
  return out;
};

/** Create a logical replication slot that decodes with wal2json. */
export const createSlot = (
  name: string,
  options: { readonly temporary?: boolean } = {},
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`SELECT pg_create_logical_replication_slot(${name}, ${plugin}, ${options.temporary ?? false})`,
    ),
  );

/** Drop a replication slot. */
export const dropSlot = (name: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`SELECT pg_drop_replication_slot(${name})`),
  );

/** Whether a replication slot with this name exists. */
export const slotExists = (name: string): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{
      n: number | string;
    }>`SELECT count(*) AS n FROM pg_replication_slots WHERE slot_name = ${name}`.pipe(
      Effect.map((rows) => Number(rows[0]?.n ?? 0) > 0),
    ),
  );

const read =
  (fn: "pg_logical_slot_get_changes" | "pg_logical_slot_peek_changes") =>
  (
    slot: string,
    options: Options = {},
  ): Effect.Effect<ReadonlyArray<Change>, SqlError, SqlClient.SqlClient> =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => {
      const args = [
        sql`${slot}`,
        sql`NULL`,
        sql`${options.limit ?? null}::int`,
        ...pluginOptions(options).flatMap(([k, v]) => [sql`${k}`, sql`${v}`]),
      ];
      return sql<{ data: string }>`SELECT data FROM ${sql.literal(fn)}(${sql.csv(args)})`.pipe(
        Effect.map((rows) => rows.map((r) => JSON.parse(r.data) as Change)),
      );
    });

/** Read and consume the changes waiting in a slot. */
export const changes = read("pg_logical_slot_get_changes");

/** Read the changes waiting in a slot without consuming them. */
export const peek = read("pg_logical_slot_peek_changes");

/** Whether a change is to this table. */
export const isFor = (
  change: Change,
  table: Table.AnyTable | string,
): change is Insert | Update | Delete | Truncate => {
  if (!("schema" in change)) return false;
  if (P.isString(table))
    return `${change.schema}.${change.table}` === table || change.table === table;
  const m = Table.meta(table);
  return (m.namespace === undefined || change.schema === m.namespace) && change.table === m.sqlName;
};

const record = (columns: ReadonlyArray<Column> | undefined): Record<string, unknown> =>
  R.fromEntries((columns ?? []).map((c) => [c.name, c.value]));

/** The new row of an insert or update, as column name to value. */
export const row = (change: Insert | Update): Record<string, unknown> => record(change.columns);

/** The old row's identity columns of an update or delete. */
export const identity = (change: Update | Delete): Record<string, unknown> =>
  record(change.identity);
