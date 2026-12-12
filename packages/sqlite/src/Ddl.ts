/**
 * SQLite DDL rendering from schema snapshots.
 */
import { Dialect, Migration, type Snapshot } from "@thomasfosterau/effect-orm";

export const quote = Dialect.sqlite.quote;
export const literal = Dialect.sqlite.literal;

const columnList = (columns: ReadonlyArray<string>) => columns.map(quote).join(", ");

const actions = (fk: {
  readonly onDelete?: string | undefined;
  readonly onUpdate?: string | undefined;
}): string =>
  `${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate.toUpperCase()}` : ""}`;

export const columnDefinition = (col: Snapshot.ColumnSnapshot): string => {
  if (col.type.endsWith("[]")) {
    return Migration.unsupported(`SQLite has no array columns (${col.name} ${col.type})`);
  }
  let line = `${quote(col.name)} ${col.type}`;
  if (col.generated) {
    line += ` GENERATED ALWAYS AS (${col.generated.expression}) ${col.generated.mode.toUpperCase()}`;
  }
  if (col.primaryKey) line += " PRIMARY KEY";
  if (col.autoIncrement) line += " AUTOINCREMENT";
  if (col.notNull && !col.primaryKey) line += " NOT NULL";
  if (col.unique) line += " UNIQUE";
  if (col.default) line += ` DEFAULT ${literal(col.default.value)}`;
  if (col.defaultSql !== undefined) line += ` DEFAULT ${col.defaultSql}`;
  if (col.collation) line += ` COLLATE ${col.collation}`;
  if (col.references) {
    if (col.references.name !== undefined) line += ` CONSTRAINT ${quote(col.references.name)}`;
    line += ` REFERENCES ${quote(col.references.table)}(${quote(col.references.column)})${actions(col.references)}`;
  }
  return line;
};

export const constraintDefinition = (table: string, c: Snapshot.ConstraintSnapshot): string => {
  const body = (() => {
    switch (c.type) {
      case "primaryKey":
        return `PRIMARY KEY (${columnList(c.columns)})`;
      case "unique":
        if (c.nullsNotDistinct) {
          return Migration.unsupported(
            `SQLite has no UNIQUE NULLS NOT DISTINCT (${table}.${c.name})`,
          );
        }
        return `UNIQUE (${columnList(c.columns)})`;
      case "check":
        return `CHECK (${c.expression})`;
      case "foreignKey":
        return `FOREIGN KEY (${columnList(c.columns)}) REFERENCES ${quote(c.references.table)}(${columnList(c.references.columns)})${actions(c)}${c.deferrable ? ` DEFERRABLE INITIALLY ${c.deferrable === "deferred" ? "DEFERRED" : "IMMEDIATE"}` : ""}`;
      case "exclude":
        return Migration.unsupported(`SQLite has no exclusion constraints (${table}.${c.name})`);
    }
  })();
  if (c.deferrable !== undefined && c.type !== "foreignKey") {
    return Migration.unsupported(`SQLite only defers foreign keys (${table}.${c.name})`);
  }
  if (c.notValid) {
    return Migration.unsupported(`SQLite has no NOT VALID constraints (${table}.${c.name})`);
  }
  const conflict =
    c.onConflict === undefined
      ? ""
      : c.type === "primaryKey" || c.type === "unique"
        ? ` ON CONFLICT ${c.onConflict.toUpperCase()}`
        : Migration.unsupported(
            `ON CONFLICT is for primary keys and unique constraints (${table}.${c.name})`,
          );
  return `CONSTRAINT ${quote(c.name)} ${body}${conflict}`;
};

export const createTable = (table: Snapshot.TableSnapshot, name: string = table.name): string =>
  `CREATE TABLE ${quote(name)} (\n  ${[
    ...table.definition.columns.map(columnDefinition),
    ...(table.definition.constraints ?? []).map((c) => constraintDefinition(table.name, c)),
  ].join(",\n  ")}\n)`;
