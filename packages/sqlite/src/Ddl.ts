/**
 * `CREATE TABLE` from table definitions. Enough to bootstrap tests and
 * examples. Real migrations (diffing definitions against a snapshot) would
 * generate files for `effect/sql/Migrator`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Table from "@effect-orm/core/Table";

const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;

const literal = (value: unknown): string => {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `'${text.replace(/'/g, "''")}'`;
};

export const createTable = (
  table: Table.AnyTable,
  options?: { readonly ifNotExists?: boolean },
): string => {
  const m = Table.meta(table);
  const lines = Object.values(m.columns).map((col) => {
    const cfg = col.config;
    let line = `${quote(col.name)} ${cfg.sqlType}`;
    if (cfg.primaryKey) line += " PRIMARY KEY";
    if (cfg.autoIncrement) line += " AUTOINCREMENT";
    if (cfg.notNull && !cfg.primaryKey) line += " NOT NULL";
    if (cfg.unique) line += " UNIQUE";
    if (cfg.defaultValue)
      line += ` DEFAULT ${literal(Schema.encodeUnknownSync(col.schema)(cfg.defaultValue.value))}`;
    if (cfg.defaultSql) line += ` DEFAULT ${cfg.defaultSql}`;
    if (cfg.references) {
      const ref = cfg.references();
      line += ` REFERENCES ${quote(ref.table)}(${quote(ref.name)})`;
    }
    return line;
  });
  return `CREATE TABLE ${options?.ifNotExists ? "IF NOT EXISTS " : ""}${quote(m.name)} (\n  ${lines.join(",\n  ")}\n)`;
};

/** Create every table, in order. */
export const create = (
  ...tables: ReadonlyArray<Table.AnyTable>
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const t of tables) yield* sql.unsafe(createTable(t));
  });
