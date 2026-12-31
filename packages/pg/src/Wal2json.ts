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
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Table } from "@thomasfosterau/effect-orm";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

/** The output plugin's name, as `pg_create_logical_replication_slot` takes it. */
export const plugin = "wal2json";

/** One column of a changed row. */
export const Column = Schema.Struct({
  name: Schema.String,
  /** The column's type, such as `integer` or `character varying(30)`. */
  type: Schema.optionalKey(Schema.String),
  /** The value: numbers and booleans as JSON, everything else as text. */
  value: Schema.Unknown,
});
export type Column = typeof Column.Type;

const transaction = {
  xid: Schema.optionalKey(Schema.Int),
  timestamp: Schema.optionalKey(Schema.String),
};

export const Begin = Schema.Struct({ action: Schema.Literal("B"), ...transaction });
export type Begin = typeof Begin.Type;

export const Commit = Schema.Struct({ action: Schema.Literal("C"), ...transaction });
export type Commit = typeof Commit.Type;

const rowChange = {
  schema: Schema.String,
  table: Schema.String,
  ...transaction,
  /** The primary key's columns, with `includePk`. */
  pk: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String }))),
};

export const Insert = Schema.Struct({
  action: Schema.Literal("I"),
  ...rowChange,
  columns: Schema.Array(Column),
});
export type Insert = typeof Insert.Type;

export const Update = Schema.Struct({
  action: Schema.Literal("U"),
  ...rowChange,
  columns: Schema.Array(Column),
  /** The old row's replica identity (its primary key, by default). */
  identity: Schema.optionalKey(Schema.Array(Column)),
});
export type Update = typeof Update.Type;

export const Delete = Schema.Struct({
  action: Schema.Literal("D"),
  ...rowChange,
  identity: Schema.Array(Column),
});
export type Delete = typeof Delete.Type;

export const Truncate = Schema.Struct({ action: Schema.Literal("T"), ...rowChange });
export type Truncate = typeof Truncate.Type;

/** A message written with `pg_logical_emit_message`. */
export const Message = Schema.Struct({
  action: Schema.Literal("M"),
  transactional: Schema.Boolean,
  prefix: Schema.String,
  content: Schema.String,
});
export type Message = typeof Message.Type;

/** One wal2json (format version 2) record. */
export const Change = Schema.Union([Begin, Commit, Insert, Update, Delete, Truncate, Message]);
export type Change = Begin | Commit | Insert | Update | Delete | Truncate | Message;

/** A record `data` didn't decode: another format version, or an unknown action. */
export class ChangeDecodeError extends Schema.TaggedError<ChangeDecodeError>(
  "effect-orm-pg/Wal2json/ChangeDecodeError",
)("ChangeDecodeError", {
  /** The record as wal2json wrote it. */
  data: Schema.String,
  cause: Schema.Defect(),
}) {}

const decodeChange = Schema.decodeUnknownEffect(Schema.fromJsonString(Change));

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

const escapeName = (name: string) => name.replace(/[\s',.*\\]/g, (character) => `\\${character}`);

const tableName = (table: Table.AnyTable | string): string => {
  if (Predicate.isString(table)) return table;
  const tableMeta = Table.meta(table);
  // A table declared without a schema: that table in any schema.
  return `${tableMeta.namespace === undefined ? "*" : escapeName(tableMeta.namespace)}.${escapeName(tableMeta.sqlName)}`;
};

/** The plugin options for `pg_logical_slot_get_changes`, as name/value pairs. */
export const pluginOptions = (options: Options = {}): ReadonlyArray<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = [["format-version", "2"]];
  const flag = (name: string, value?: boolean) => {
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
  ): Effect.Effect<ReadonlyArray<Change>, SqlError | ChangeDecodeError, SqlClient.SqlClient> =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => {
      const args = [
        sql`${slot}`,
        sql`NULL`,
        sql`${options.limit ?? null}::int`,
        ...pluginOptions(options).flatMap(([key, value]) => [sql`${key}`, sql`${value}`]),
      ];
      return sql<{ data: string }>`SELECT data FROM ${sql.literal(fn)}(${sql.csv(args)})`.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (result) =>
              decodeChange(result.data).pipe(
                Effect.mapError((cause) => new ChangeDecodeError({ data: result.data, cause })),
              ),
            { concurrency: 1 },
          ),
        ),
      );
    });

/**
 * Read and consume the changes waiting in a slot. They are gone from the
 * slot even when one fails to decode (`ChangeDecodeError`). To lose none,
 * `peek` them, and once they are handled move the slot past them with
 * `pg_replication_slot_advance(slot, lsn)`.
 */
export const changes = read("pg_logical_slot_get_changes");

/** Read the changes waiting in a slot without consuming them. */
export const peek = read("pg_logical_slot_peek_changes");

/** Whether a change is to this table. */
export const isFor = (
  change: Change,
  table: Table.AnyTable | string,
): change is Insert | Update | Delete | Truncate => {
  if (!("schema" in change)) return false;
  if (Predicate.isString(table))
    return `${change.schema}.${change.table}` === table || change.table === table;
  const tableMeta = Table.meta(table);
  return (
    (tableMeta.namespace === undefined || change.schema === tableMeta.namespace) &&
    change.table === tableMeta.sqlName
  );
};

const record = (columns?: ReadonlyArray<Column>): MutableRow =>
  Record.fromEntries((columns ?? []).map((current) => [current.name, current.value]));

/** The new row of an insert or update, as column name to value. */
export const row = (change: Insert | Update): MutableRow => record(change.columns);

/** The old row's identity columns of an update or delete. */
export const identity = (change: Update | Delete): MutableRow => record(change.identity);
