/**
 * SQLite DDL rendering from schema snapshots.
 */
import * as Option from "effect/Option";
import * as Array from "effect/Array";
import { constraintBody } from "@thomasfosterau/effect-orm/internal/constraintBody";
import { Dialect, Migration, type Snapshot } from "@thomasfosterau/effect-orm";

export const quote = Dialect.sqlite.quote;
export const literal = Dialect.sqlite.literal;

const columnList = (columns: ReadonlyArray<string>) => columns.map(quote).join(", ");

const actions = (fk: { readonly onDelete?: string; readonly onUpdate?: string }): string =>
  `${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate.toUpperCase()}` : ""}`;

/** The affinity a column's declared type gives it (SQLite's rules, in order). */
const affinity = (type: string): "INTEGER" | "TEXT" | "BLOB" | "REAL" | "NUMERIC" => {
  const t = type.toUpperCase();
  if (t.includes("INT")) return "INTEGER";
  if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT")) return "TEXT";
  if (t === "" || t.includes("BLOB")) return "BLOB";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "REAL";
  return "NUMERIC";
};

/**
 * The type a `STRICT` table's column takes for a declared type: the one its
 * affinity gives, or `ANY` for numeric affinity.
 */
export const strictType = (type: string): string => {
  const t = type.toUpperCase();
  if (t === "INT" || t === "INTEGER" || t === "REAL" || t === "TEXT" || t === "BLOB" || t === "ANY")
    return t;
  const a = affinity(t);
  return a === "NUMERIC" ? "ANY" : a;
};

/**
 * Whether copying a column into one of another type keeps every value. The new
 * type's affinity may reformat a value: `'007'` becomes 7 in an INTEGER column,
 * and an integer past 2^53 or a long decimal is rounded in a REAL or TEXT one.
 */
export const keepsValues = (before: string, after: string): boolean => {
  const from = affinity(before);
  const to = affinity(after);
  if (from === to || to === "BLOB") return true;
  if (from === "INTEGER") return to === "TEXT" || to === "NUMERIC";
  return (from === "REAL" || from === "NUMERIC") && (to === "INTEGER" || to === "NUMERIC");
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
  const body = constraintBody(c, {
    columnList,
    unique: (k) =>
      k.nullsNotDistinct
        ? Migration.unsupported(`SQLite has no UNIQUE NULLS NOT DISTINCT (${table}.${k.name})`)
        : `UNIQUE (${columnList(k.columns)})`,
    foreignKey: (k) =>
      `FOREIGN KEY (${columnList(k.columns)}) REFERENCES ${quote(k.references.table)}(${columnList(k.references.columns)})${actions(k)}${k.deferrable ? ` DEFERRABLE INITIALLY ${k.deferrable === "deferred" ? "DEFERRED" : "IMMEDIATE"}` : ""}`,
    exclude: (k) =>
      Migration.unsupported(`SQLite has no exclusion constraints (${table}.${k.name})`),
  });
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
  // SAFETY: a SQLite table's options are its `strict` and `withoutRowid` flags.
  ((table.definition.options ?? {}) as { readonly strict?: boolean }).strict === true;

export const createTable = (table: Snapshot.TableSnapshot, name: string = table.name): string => {
  // SAFETY: a SQLite table's options are its `strict` and `withoutRowid` flags.
  const options = (table.definition.options ?? {}) as {
    readonly strict?: boolean;
    readonly withoutRowid?: boolean;
  };
  Option.map(
    Array.findFirst(postgresOptions, (k) => k in options),
    (k) => Migration.unsupported(`Table ${table.name}: SQLite has no ${k} (a Postgres option)`),
  );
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
