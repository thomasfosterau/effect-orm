/**
 * Table-level constraints, declared in the third argument of `Table.make`:
 *
 *     const versions = Table.make("note_versions", {
 *       noteId: Column.integer().named("note_id"),
 *       version: Column.integer(),
 *       slug: Column.text().nullable(),
 *       words: Column.integer(),
 *     }, (t) => [
 *       Constraint.primaryKey({ columns: [t.noteId, t.version] }),
 *       Constraint.unique().on(t.noteId, t.slug).nullsNotDistinct(),
 *       Constraint.check("note_versions_words_check", gte(t.words, 0)),
 *       Constraint.foreignKey({
 *         columns: [t.noteId],
 *         foreignColumns: [notes.id],
 *         onDelete: "cascade",
 *       }),
 *     ])
 *
 * The callback runs when the table is first snapshotted, so it may refer to
 * tables declared after this one. Unnamed constraints get Postgres's
 * conventional names (`<table>_pkey`, `<table>_<columns>_key`,
 * `<table>_<columns>_fkey`), which the migrator uses to alter them.
 */
import type { AnyCodec, ColumnRef, ReferentialAction } from "./Column.ts";
import { Compiler, type Dialect } from "./Dialect.ts";
import type { Expr } from "./Expr.ts";

export type { ReferentialAction } from "./Column.ts";

export const TypeId: unique symbol = Symbol.for("effect-orm/Constraint");
export type TypeId = typeof TypeId;

/** A column of the table being declared. */
export interface KeyColumn {
  readonly _tag: "Column";
  readonly table: string;
  readonly namespace?: string | undefined;
  readonly name: string;
  readonly codec: AnyCodec;
}

type Columns = readonly [KeyColumn, ...Array<KeyColumn>];

type TableOf<C extends ReadonlyArray<KeyColumn>> = C[number]["table"];

type CodecType<C> = C extends { readonly codec: { readonly Type: infer T } } ? T : never;

interface Base<L extends string> {
  /** Phantom: the table whose columns the constraint uses. */
  readonly [TypeId]: { readonly _Table: (_: never) => L };
  readonly name: string | undefined;
}

export interface PrimaryKey<L extends string = string> extends Base<L> {
  readonly _tag: "PrimaryKey";
  readonly columns: ReadonlyArray<KeyColumn>;
}

export interface Unique<L extends string = string> extends Base<L> {
  readonly _tag: "Unique";
  readonly columns: ReadonlyArray<KeyColumn>;
  /** Whether rows whose key columns are `NULL` collide. SQL's default is `"distinct"`: they don't. */
  readonly nulls: "distinct" | "not distinct";
  /** `UNIQUE NULLS NOT DISTINCT`: `NULL`s in the key collide too (Postgres 15+). */
  readonly nullsNotDistinct: () => Unique<L>;
}

export interface Check<L extends string = string> extends Base<L> {
  readonly _tag: "Check";
  readonly name: string;
  readonly expression: Expr<unknown, L>;
}

export interface ForeignKey<L extends string = string> extends Base<L> {
  readonly _tag: "ForeignKey";
  readonly columns: ReadonlyArray<KeyColumn>;
  readonly foreignColumns: ReadonlyArray<KeyColumn>;
  readonly onDelete: ReferentialAction | undefined;
  readonly onUpdate: ReferentialAction | undefined;
}

export type Constraint<L extends string = string> =
  | PrimaryKey<L>
  | Unique<L>
  | Check<L>
  | ForeignKey<L>;

export type AnyConstraint = Constraint<any>;

const phantom = {} as Base<any>[TypeId];

/**
 * A primary key over one or more columns, for tables whose key is not a
 * single column (join tables, `(id, version)` keys).
 */
export const primaryKey = <const C extends Columns>(options: {
  readonly columns: C;
  readonly name?: string;
}): PrimaryKey<TableOf<C>> => ({
  [TypeId]: phantom,
  _tag: "PrimaryKey",
  name: options.name,
  columns: options.columns,
});

const makeUnique = <L extends string>(
  name: string | undefined,
  columns: ReadonlyArray<KeyColumn>,
  nulls: Unique["nulls"],
): Unique<L> => ({
  [TypeId]: phantom,
  _tag: "Unique",
  name,
  columns,
  nulls,
  nullsNotDistinct: () => makeUnique(name, columns, "not distinct"),
});

/**
 * A unique constraint over one or more columns:
 *
 *     Constraint.unique("follows_pair_key").on(t.followerId, t.followeeId)
 *     Constraint.unique().on(t.ownerId, t.slug).nullsNotDistinct()
 */
export const unique = (
  name?: string,
): { readonly on: <const C extends Columns>(...columns: C) => Unique<TableOf<C>> } => ({
  on: (...columns) => makeUnique(name, columns, "distinct"),
});

/**
 * A check constraint. The expression is rendered into the DDL, so build it
 * from this table's columns and constants (or `sql`):
 *
 *     Constraint.check("tasks_priority_check", between(t.priority, 1, 5))
 *     Constraint.check("tasks_dates_check", sql`${t.startsOn} <= ${t.dueOn}`)
 */
export const check = <L extends string = never>(
  name: string,
  expression: Expr<unknown, L>,
): Check<L> => ({ [TypeId]: phantom, _tag: "Check", name, expression });

/**
 * A foreign key over one or more columns. `foreignColumns` must be columns of
 * one table, with the same decoded types, in the same order:
 *
 *     Constraint.foreignKey({
 *       columns: [t.noteId, t.noteVersion],
 *       foreignColumns: [noteVersions.noteId, noteVersions.version],
 *       onDelete: "cascade",
 *       onUpdate: "cascade",
 *     })
 */
export const foreignKey = <const C extends Columns>(options: {
  readonly columns: C;
  readonly foreignColumns: { readonly [K in keyof C]: ColumnRef<CodecType<C[K]>> };
  readonly name?: string;
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
}): ForeignKey<TableOf<C>> => ({
  [TypeId]: phantom,
  _tag: "ForeignKey",
  name: options.name,
  columns: options.columns,
  foreignColumns: options.foreignColumns as unknown as ReadonlyArray<KeyColumn>,
  onDelete: options.onDelete,
  onUpdate: options.onUpdate,
});

export const isConstraint = (u: unknown): u is AnyConstraint =>
  typeof u === "object" && u !== null && TypeId in u;

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export type ConstraintSnapshot =
  | { readonly type: "primaryKey"; readonly name: string; readonly columns: ReadonlyArray<string> }
  | {
      readonly type: "unique";
      readonly name: string;
      readonly columns: ReadonlyArray<string>;
      readonly nullsNotDistinct?: true;
    }
  | { readonly type: "check"; readonly name: string; readonly expression: string }
  | {
      readonly type: "foreignKey";
      readonly name: string;
      readonly columns: ReadonlyArray<string>;
      readonly references: {
        readonly table: string;
        readonly namespace?: string;
        readonly columns: ReadonlyArray<string>;
      };
      readonly onDelete?: ReferentialAction;
      readonly onUpdate?: ReferentialAction;
    };

/** The name Postgres would give the constraint, used when none is declared. */
export const defaultName = (
  table: string,
  type: "primaryKey" | "unique" | "foreignKey",
  columns: ReadonlyArray<string>,
): string =>
  type === "primaryKey"
    ? `${table}_pkey`
    : `${table}_${columns.join("_")}_${type === "unique" ? "key" : "fkey"}`;

const columnNames = (table: string, label: string, columns: ReadonlyArray<KeyColumn>) => {
  if (columns.length === 0) throw new Error(`${label} on ${table} has no columns`);
  return columns.map((c) => {
    if (c.table !== table) {
      throw new Error(`${label} on ${table}: column ${c.table}.${c.name} is from another table`);
    }
    return c.name;
  });
};

/**
 * The constraint as the database sees it. `table` is the table's name as it
 * is bound (its columns' `table`), `sqlName` its name in the database.
 */
export const snapshot = (
  constraint: AnyConstraint,
  table: string,
  sqlName: string,
  dialect: Dialect,
): ConstraintSnapshot => {
  switch (constraint._tag) {
    case "PrimaryKey": {
      const columns = columnNames(table, "Primary key", constraint.columns);
      return {
        type: "primaryKey",
        name: constraint.name ?? defaultName(sqlName, "primaryKey", columns),
        columns,
      };
    }
    case "Unique": {
      const columns = columnNames(table, "Unique constraint", constraint.columns);
      return {
        type: "unique",
        name: constraint.name ?? defaultName(sqlName, "unique", columns),
        columns,
        ...(constraint.nulls === "not distinct" ? { nullsNotDistinct: true as const } : {}),
      };
    }
    case "Check":
      return {
        type: "check",
        name: constraint.name,
        expression: new Compiler(dialect, true).node(constraint.expression.node, false),
      };
    case "ForeignKey": {
      const label = "Foreign key";
      const columns = columnNames(table, label, constraint.columns);
      const foreign = constraint.foreignColumns;
      if (foreign.length !== columns.length) {
        throw new Error(
          `${label} on ${sqlName} (${columns.join(", ")}) references ${foreign.length} columns`,
        );
      }
      const target = foreign[0]!.table;
      const namespace = foreign[0]!.namespace;
      return {
        type: "foreignKey",
        name: constraint.name ?? defaultName(sqlName, "foreignKey", columns),
        columns,
        references: {
          table: target,
          ...(namespace !== undefined ? { namespace } : {}),
          columns: columnNames(target, label, foreign),
        },
        ...(constraint.onDelete ? { onDelete: constraint.onDelete } : {}),
        ...(constraint.onUpdate ? { onUpdate: constraint.onUpdate } : {}),
      };
    }
  }
};
