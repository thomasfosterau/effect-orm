/**
 * SQLite DDL rendering from schema snapshots.
 */
import type { Snapshot } from "@effect-orm/core";

export const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;

export const literal = (value: unknown): string => {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `'${text.replace(/'/g, "''")}'`;
};

export const columnDefinition = (col: Snapshot.ColumnSnapshot): string => {
  let line = `${quote(col.name)} ${col.type}`;
  if (col.primaryKey) line += " PRIMARY KEY";
  if (col.autoIncrement) line += " AUTOINCREMENT";
  if (col.notNull && !col.primaryKey) line += " NOT NULL";
  if (col.unique) line += " UNIQUE";
  if (col.default) line += ` DEFAULT ${literal(col.default.value)}`;
  if (col.defaultSql !== undefined) line += ` DEFAULT ${col.defaultSql}`;
  if (col.references) {
    line += ` REFERENCES ${quote(col.references.table)}(${quote(col.references.column)})`;
  }
  return line;
};

export const createTable = (table: Snapshot.TableSnapshot, name: string = table.name): string =>
  `CREATE TABLE ${quote(name)} (\n  ${table.columns.map(columnDefinition).join(",\n  ")}\n)`;
