/**
 * Schema snapshots and diffs, the dialect-neutral half of migrations.
 *
 * A snapshot is plain JSON describing a declared database's tables as the
 * database sees them (SQL names, SQL types, encoded defaults). Migrators
 * store the snapshot they last applied in a state table, diff it against
 * the current declaration and render the changes for their dialect.
 */
import * as Schema from "effect/Schema";
import type * as Database from "./Database.ts";
import * as Table from "./Table.ts";

export interface ColumnSnapshot {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly autoIncrement: boolean;
  readonly unique: boolean;
  /** A constant default, already encoded for the database. */
  readonly default?: { readonly value: unknown };
  /** A SQL expression default. */
  readonly defaultSql?: string;
  readonly references?: { readonly table: string; readonly column: string };
}

export interface TableSnapshot {
  readonly name: string;
  readonly columns: ReadonlyArray<ColumnSnapshot>;
}

export interface Snapshot {
  readonly version: 1;
  readonly tables: ReadonlyArray<TableSnapshot>;
}

export const empty: Snapshot = { version: 1, tables: [] };

const columnSnapshot = (col: Table.AnyColumn): ColumnSnapshot => {
  const cfg = col.config;
  const ref = cfg.references?.();
  return {
    name: col.name,
    type: cfg.sqlType,
    notNull: cfg.notNull,
    primaryKey: cfg.primaryKey,
    autoIncrement: cfg.autoIncrement,
    unique: cfg.unique,
    ...(cfg.defaultValue
      ? { default: { value: Schema.encodeUnknownSync(col.schema)(cfg.defaultValue.value) } }
      : {}),
    ...(cfg.defaultSql !== undefined ? { defaultSql: cfg.defaultSql } : {}),
    ...(ref ? { references: { table: ref.table, column: ref.name } } : {}),
  };
};

/** Snapshot a declaration. Tables are ordered so referenced tables come first. */
export const fromDatabase = (database: Database.AnyDatabase): Snapshot => {
  const tables = Object.values(database.tables).map((table): TableSnapshot => {
    const m = Table.meta(table);
    return { name: m.sqlName, columns: Object.values(m.columns).map(columnSnapshot) };
  });
  return { version: 1, tables: sortByDependency(tables) };
};

const sortByDependency = (tables: ReadonlyArray<TableSnapshot>): ReadonlyArray<TableSnapshot> => {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const out: Array<TableSnapshot> = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (t: TableSnapshot) => {
    if (state.get(t.name) !== undefined) return; // done, or a cycle (left to the database)
    state.set(t.name, "visiting");
    for (const c of t.columns) {
      const dep = c.references && byName.get(c.references.table);
      if (dep && dep !== t) visit(dep);
    }
    state.set(t.name, "done");
    out.push(t);
  };
  tables.forEach(visit);
  return out;
};

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

export type Change =
  | { readonly _tag: "CreateTable"; readonly table: TableSnapshot }
  | { readonly _tag: "DropTable"; readonly table: TableSnapshot }
  | { readonly _tag: "AddColumn"; readonly table: string; readonly column: ColumnSnapshot }
  | { readonly _tag: "DropColumn"; readonly table: string; readonly column: ColumnSnapshot }
  | {
      readonly _tag: "AlterColumn";
      readonly table: string;
      readonly before: ColumnSnapshot;
      readonly after: ColumnSnapshot;
    };

/** Changes that can lose data. Migrators refuse them unless asked. */
export const isDestructive = (change: Change): boolean =>
  change._tag === "DropTable" || change._tag === "DropColumn";

const sameColumn = (a: ColumnSnapshot, b: ColumnSnapshot) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The changes that turn `from` into `to`. Renames are not detected: a
 * renamed column shows up as a drop plus an add (and is therefore
 * destructive), which is the safe reading.
 */
export const diff = (from: Snapshot, to: Snapshot): ReadonlyArray<Change> => {
  const before = new Map(from.tables.map((t) => [t.name, t]));
  const after = new Map(to.tables.map((t) => [t.name, t]));
  const changes: Array<Change> = [];
  for (const table of to.tables) {
    const old = before.get(table.name);
    if (!old) {
      changes.push({ _tag: "CreateTable", table });
      continue;
    }
    const oldCols = new Map(old.columns.map((c) => [c.name, c]));
    const newCols = new Set(table.columns.map((c) => c.name));
    for (const column of table.columns) {
      const prev = oldCols.get(column.name);
      if (!prev) changes.push({ _tag: "AddColumn", table: table.name, column });
      else if (!sameColumn(prev, column))
        changes.push({ _tag: "AlterColumn", table: table.name, before: prev, after: column });
    }
    for (const column of old.columns) {
      if (!newCols.has(column.name))
        changes.push({ _tag: "DropColumn", table: table.name, column });
    }
  }
  for (const table of [...from.tables].reverse()) {
    if (!after.has(table.name)) changes.push({ _tag: "DropTable", table });
  }
  return changes;
};

/** A one-line, human readable description of a change. */
export const describe = (change: Change): string => {
  switch (change._tag) {
    case "CreateTable":
      return `create table ${change.table.name}`;
    case "DropTable":
      return `drop table ${change.table.name}`;
    case "AddColumn":
      return `add column ${change.table}.${change.column.name}`;
    case "DropColumn":
      return `drop column ${change.table}.${change.column.name}`;
    case "AlterColumn":
      return `alter column ${change.table}.${change.after.name}`;
  }
};

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

const ColumnSnapshotSchema = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  notNull: Schema.Boolean,
  primaryKey: Schema.Boolean,
  autoIncrement: Schema.Boolean,
  unique: Schema.Boolean,
  default: Schema.optionalKey(Schema.Struct({ value: Schema.Unknown })),
  defaultSql: Schema.optionalKey(Schema.String),
  references: Schema.optionalKey(Schema.Struct({ table: Schema.String, column: Schema.String })),
});

/** Decodes a snapshot stored as JSON text, as migrators keep it. */
export const SnapshotFromJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tables: Schema.Array(
      Schema.Struct({ name: Schema.String, columns: Schema.Array(ColumnSnapshotSchema) }),
    ),
  }),
);
