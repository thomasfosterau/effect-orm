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

/**
 * The type a `STRICT` table's column takes for a declared type: the one its
 * affinity gives (SQLite's rules, in order), or `ANY` for numeric affinity.
 */
export const strictType = (type: string): string => {
  const t = type.toUpperCase();
  if (t === "INT" || t === "INTEGER" || t === "REAL" || t === "TEXT" || t === "BLOB" || t === "ANY")
    return t;
  if (t.includes("INT")) return "INTEGER";
  if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT")) return "TEXT";
  if (t === "" || t.includes("BLOB")) return "BLOB";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "REAL";
  return "ANY";
};

export const columnDefinition = (col: Snapshot.ColumnSnapshot, strict: boolean = false): string => {
  if (col.type.endsWith("[]")) {
    return Migration.unsupported(`SQLite has no array columns (${col.name} ${col.type})`);
  }
  let line = `${quote(col.name)} ${strict ? strictType(col.type) : col.type}`;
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

/** Table options of Postgres, which SQLite has no form of. */
const postgresOptions = [
  "partitionBy",
  "rowLevelSecurity",
  "unlogged",
  "storage",
  "tablespace",
  "inherits",
  "partitionOf",
];

/** Whether a table is `STRICT` (see `Table.strict`). */
export const isStrict = (table: Snapshot.TableSnapshot): boolean =>
  (table.definition.options as { readonly strict?: boolean } | undefined)?.strict === true;

export const createTable = (table: Snapshot.TableSnapshot, name: string = table.name): string => {
  const options = (table.definition.options ?? {}) as {
    readonly strict?: boolean;
    readonly withoutRowid?: boolean;
  };
  for (const k of postgresOptions) {
    if (k in options) {
      return Migration.unsupported(`Table ${table.name}: SQLite has no ${k} (a Postgres option)`);
    }
  }
  const strict = options.strict === true;
  const suffix = [
    ...(options.withoutRowid ? ["WITHOUT ROWID"] : []),
    ...(strict ? ["STRICT"] : []),
  ].join(", ");
  return `CREATE TABLE ${quote(name)} (\n  ${[
    ...table.definition.columns.map((c) => columnDefinition(c, strict)),
    ...(table.definition.constraints ?? []).map((c) => constraintDefinition(table.name, c)),
  ].join(",\n  ")}\n)${suffix ? ` ${suffix}` : ""}`;
};
