/**
 * SQLite DDL rendering from schema snapshots.
 */
import { Dialect, type Snapshot } from "@thomasfosterau/effect-orm";

export const quote = Dialect.sqlite.quote;
export const literal = Dialect.sqlite.literal;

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
  `CREATE TABLE ${quote(name)} (\n  ${table.definition.columns.map(columnDefinition).join(",\n  ")}\n)`;
