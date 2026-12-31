/**
 * Typed SQLite `PRAGMA`s.
 *
 *     yield* Pragma.setForeignKeys(true)
 *     yield* Pragma.journalMode()          // "wal"
 *     yield* Pragma.setUserVersion(3)
 *     yield* Pragma.tableInfo(posts)       // [{ name: "id", type: "INTEGER", primaryKey: 1, ... }]
 *     yield* Pragma.integrityCheck()       // [] when the database is sound
 *
 * Pragmas that change the connection (`foreign_keys`, `journal_mode`)
 * apply to the connection they run on.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import * as Option from "effect/Option";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect, Table } from "@thomasfosterau/effect-orm";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

type Pragma<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

const quote = Dialect.sqlite.quote;

const rows = <A extends object>(statement: string): Pragma<ReadonlyArray<A>> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(statement).withoutTransform);

/** The first column of the first row. */
const value = (statement: string): Pragma<unknown> =>
  Effect.map(rows<MutableRow>(statement), (mutableRows) => {
    const first = mutableRows[0];
    return first === undefined ? undefined : Record.values(first)[0];
  });

const tableName = (target: Table.AnyTable | string) =>
  Predicate.isString(target) ? quote(target) : quote(Table.meta(target).sqlName);

/** `PRAGMA foreign_keys`: whether foreign keys are enforced on this connection. */
export const foreignKeys: Pragma<boolean> = Effect.map(
  value("PRAGMA foreign_keys"),
  (innerValue) => Number(innerValue) === 1,
);

/** `PRAGMA foreign_keys = ON | OFF` (no effect inside a transaction). */
export const setForeignKeys = (on: boolean): Pragma<void> =>
  Effect.asVoid(rows(`PRAGMA foreign_keys = ${on ? "ON" : "OFF"}`));

export type JournalMode = "delete" | "truncate" | "persist" | "memory" | "wal" | "off";

/** `PRAGMA journal_mode`. */
export const journalMode: Pragma<JournalMode> = Effect.map(
  value("PRAGMA journal_mode"),
  // SAFETY: SQLite reports the journal mode as one of `JournalMode`'s values, in any case.
  (innerValue) => String(innerValue).toLowerCase() as JournalMode,
);

/**
 * `PRAGMA journal_mode = mode`, returning the mode now in effect (an
 * in-memory database stays `memory`).
 */
export const setJournalMode = (mode: JournalMode): Pragma<JournalMode> =>
  Effect.map(
    value(`PRAGMA journal_mode = ${mode.toUpperCase()}`),
    // SAFETY: SQLite reports the journal mode as one of `JournalMode`'s values, in any case.
    (innerValue) => String(innerValue).toLowerCase() as JournalMode,
  );

/** `PRAGMA user_version`: an integer the application keeps in the database header. */
export const userVersion: Pragma<number> = Effect.map(value("PRAGMA user_version"), Number);

/** `PRAGMA user_version = n`. */
export const setUserVersion = (version: number): Pragma<void> =>
  Effect.asVoid(rows(`PRAGMA user_version = ${Math.trunc(version)}`));

export interface ColumnInfo {
  /** The column's position, from 0. */
  readonly cid: number;
  readonly name: string;
  /** The declared type, as written (`INTEGER`, `TEXT`...). */
  readonly type: string;
  readonly notNull: boolean;
  /** The default's SQL text, if any. */
  readonly defaultValue: Option.Option<string>;
  /** The column's position in the primary key, from 1; 0 when it is not in it. */
  readonly primaryKey: number;
}

/** `PRAGMA table_info(table)`: a table's columns. */
export const tableInfo = (table: Table.AnyTable | string): Pragma<ReadonlyArray<ColumnInfo>> =>
  Effect.map(
    rows<{
      cid: number | bigint;
      name: string;
      type: string;
      notnull: number | bigint;
      dflt_value: SqlNullable<string>;
      pk: number | bigint;
    }>(`PRAGMA table_info(${tableName(table)})`),
    (result) =>
      result.map((current) => ({
        cid: Number(current.cid),
        name: current.name,
        type: current.type,
        notNull: Number(current.notnull) === 1,
        defaultValue: Option.fromNullOr(current.dflt_value),
        primaryKey: Number(current.pk),
      })),
  );

const problems = (statement: string): Pragma<ReadonlyArray<string>> =>
  Effect.map(rows<MutableRow>(statement), (mutableRows) => {
    const messages = mutableRows.map((row) => String(Record.values(row)[0]));
    return messages.length === 1 && messages[0] === "ok" ? [] : messages;
  });

/** `PRAGMA integrity_check`: the problems found, empty when the database is sound. */
export const integrityCheck = (maxErrors?: number): Pragma<ReadonlyArray<string>> =>
  problems(
    maxErrors === undefined ? "PRAGMA integrity_check" : `PRAGMA integrity_check(${maxErrors})`,
  );

/** `PRAGMA quick_check`: a faster `integrityCheck` that skips index contents. */
export const quickCheck: Pragma<ReadonlyArray<string>> = problems("PRAGMA quick_check");

export interface ForeignKeyViolation {
  /** The table with the dangling reference. */
  readonly table: string;
  readonly rowid: Option.Option<number>;
  /** The table it refers to. */
  readonly parent: string;
  /** The foreign key's id in `PRAGMA foreign_key_list`. */
  readonly fkid: number;
}

/** `PRAGMA foreign_key_check`: rows whose foreign keys point nowhere. */
export const foreignKeyCheck = (
  table?: Table.AnyTable | string,
): Pragma<ReadonlyArray<ForeignKeyViolation>> =>
  Effect.map(
    rows<{
      table: string;
      rowid: SqlNullable<number | bigint>;
      parent: string;
      fkid: number | bigint;
    }>(
      table === undefined
        ? "PRAGMA foreign_key_check"
        : `PRAGMA foreign_key_check(${tableName(table)})`,
    ),
    (result) =>
      result.map((innerValue) => ({
        table: innerValue.table,
        rowid: Option.map(Option.fromNullOr(innerValue.rowid), Number),
        parent: innerValue.parent,
        fkid: Number(innerValue.fkid),
      })),
  );

/** `PRAGMA optimize`: let SQLite run `ANALYZE` where it thinks it helps. */
export const optimize: Pragma<void> = Effect.asVoid(rows("PRAGMA optimize"));

/** `VACUUM`, or `VACUUM INTO 'file'` to write a compacted copy. Outside a transaction. */
export const vacuum = (options: { readonly into?: string } = {}): Pragma<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      options.into === undefined
        ? sql.unsafe("VACUUM").withoutTransform
        : sql.unsafe("VACUUM INTO ?", [options.into]).withoutTransform,
    ),
  );

/** `ANALYZE [table]`: planner statistics. */
export const analyze = (table?: Table.AnyTable): Pragma<void> =>
  Effect.asVoid(rows(table === undefined ? "ANALYZE" : `ANALYZE ${tableName(table)}`));

/** `REINDEX [table | index]`: rebuild indexes. */
export const reindex = (target?: Table.AnyTable | { readonly name: string }): Pragma<void> =>
  Effect.asVoid(
    rows(
      target === undefined
        ? "REINDEX"
        : `REINDEX ${Table.isTable(target) ? tableName(target) : quote(target.name)}`,
    ),
  );
