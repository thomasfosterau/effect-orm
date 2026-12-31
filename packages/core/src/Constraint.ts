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
import { DeclarationError } from "./DeclarationError.ts";
import { definedKeys } from "./internal/defined.ts";
import { Compiler, type Dialect, type PostgresOnly, type SqliteOnly } from "./Dialect.ts";
import type { AnyExpr, Expr } from "./Expr.ts";
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Match from "effect/Match";
import * as Option from "effect/Option";

export type { ReferentialAction } from "./Column.ts";

export const TypeId: unique symbol = Symbol.for("effect-orm/Constraint");
export type TypeId = typeof TypeId;

/** A column of the table being declared. */
export interface KeyColumn {
  readonly _tag: "Column";
  readonly table: string;
  readonly namespace?: string;
  readonly name: string;
  readonly codec: AnyCodec;
}

type Columns = readonly [KeyColumn, ...Array<KeyColumn>];

type TableOf<C extends ReadonlyArray<KeyColumn>> = C[number]["table"];

type CodecType<C> = C extends { readonly codec: { readonly Type: infer T } } ? T : never;

/** SQLite's conflict resolution for a constraint (`ON CONFLICT REPLACE`...). */
export type ConflictResolution = "rollback" | "abort" | "fail" | "ignore" | "replace";

/** When a deferrable constraint is checked: per statement, or at commit. */
export interface DeferrableOptions {
  /** `INITIALLY DEFERRED`: checked at commit unless `SET CONSTRAINTS ... IMMEDIATE`. */
  readonly initiallyDeferred?: boolean;
}

/** Options shared by every constraint, as its snapshot keeps them. */
interface Options {
  /** `DEFERRABLE`, and when it is checked. */
  readonly deferral?: "immediate" | "deferred";
  /** `NOT VALID`. */
  readonly unvalidated?: boolean;
  /** SQLite's `ON CONFLICT`. */
  readonly conflict?: ConflictResolution;
}

interface Base<L extends string> extends Options {
  /** Phantom: the table whose columns the constraint uses. */
  readonly [TypeId]: { readonly _Table: (_: never) => L };
}

/** A constraint whose name may be left to the dialect's default. */
interface Named {
  /** The name it was declared with; none gets the dialect's default name. */
  readonly name: Option.Option<string>;
}

export interface PrimaryKey<L extends string = string> extends Base<L>, Named {
  readonly _tag: "PrimaryKey";
  readonly columns: ReadonlyArray<KeyColumn>;
  /** `DEFERRABLE [INITIALLY DEFERRED]` (Postgres): checked later than each row. */
  readonly deferrable: (options?: DeferrableOptions) => PrimaryKey<L | PostgresOnly>;
  /** SQLite's `ON CONFLICT <resolution>`: what an insert or update that breaks it does. */
  readonly onConflict: (resolution: ConflictResolution) => PrimaryKey<L | SqliteOnly>;
}

export interface Unique<L extends string = string> extends Base<L>, Named {
  readonly _tag: "Unique";
  readonly columns: ReadonlyArray<KeyColumn>;
  /** Whether rows whose key columns are `NULL` collide. SQL's default is `"distinct"`: they don't. */
  readonly nulls: "distinct" | "not distinct";
  /** `UNIQUE NULLS NOT DISTINCT`: `NULL`s in the key collide too (Postgres 15+). */
  readonly nullsNotDistinct: () => Unique<L>;
  /** `DEFERRABLE [INITIALLY DEFERRED]` (Postgres): checked later than each row. */
  readonly deferrable: (options?: DeferrableOptions) => Unique<L | PostgresOnly>;
  /** SQLite's `ON CONFLICT <resolution>`: what an insert or update that breaks it does. */
  readonly onConflict: (resolution: ConflictResolution) => Unique<L | SqliteOnly>;
}

export interface Check<L extends string = string> extends Base<L> {
  readonly _tag: "Check";
  readonly name: string;
  readonly expression: Expr<unknown, L>;
  /**
   * `NOT VALID` (Postgres): added without checking the rows already there.
   * Drop it later to have the migrator `VALIDATE CONSTRAINT`.
   */
  readonly notValid: () => Check<L | PostgresOnly>;
}

export interface ForeignKey<L extends string = string> extends Base<L>, Named {
  readonly _tag: "ForeignKey";
  readonly columns: ReadonlyArray<KeyColumn>;
  readonly foreignColumns: ReadonlyArray<KeyColumn>;
  readonly onDelete: Option.Option<ReferentialAction>;
  readonly onUpdate: Option.Option<ReferentialAction>;
  /** `DEFERRABLE [INITIALLY DEFERRED]`: checked later than each row (both dialects). */
  readonly deferrable: (options?: DeferrableOptions) => ForeignKey<L>;
  /**
   * `NOT VALID` (Postgres): added without checking the rows already there.
   * Drop it later to have the migrator `VALIDATE CONSTRAINT`.
   */
  readonly notValid: () => ForeignKey<L | PostgresOnly>;
}

/** One element of an exclusion constraint: an expression and the operator rows must not all match by. */
export type ExcludeElement<L extends string> = readonly [Expr<unknown, L>, string];

export interface Exclude<L extends string = string> extends Base<L>, Named {
  readonly _tag: "Exclude";
  /** The index method: `gist` (the usual one), `spgist`, `btree`, `hash`. */
  readonly using: string;
  readonly elements: ReadonlyArray<readonly [AnyExpr, string]>;
  /** `WHERE`: the rows it applies to; none for every row. */
  readonly where: Option.Option<AnyExpr>;
  /** `DEFERRABLE [INITIALLY DEFERRED]`. */
  readonly deferrable: (options?: DeferrableOptions) => Exclude<L>;
}

export type Constraint<L extends string = string> =
  | PrimaryKey<L>
  | Unique<L>
  | Check<L>
  | ForeignKey<L>
  | Exclude<L>;

export type AnyConstraint = Constraint<any>;

// SAFETY: the brand is a phantom type: nothing reads it at run time.
const phantom = {} as Base<any>[TypeId];

/**
 * A primary key over one or more columns, for tables whose key is not a
 * single column (join tables, `(id, version)` keys).
 */
const deferral = (options?: DeferrableOptions) =>
  options?.initiallyDeferred ? ("deferred" as const) : ("immediate" as const);

const makePrimaryKey = <L extends string>(
  name: Option.Option<string>,
  columns: ReadonlyArray<KeyColumn>,
  options: Options,
): PrimaryKey<L> => ({
  [TypeId]: phantom,
  _tag: "PrimaryKey",
  name,
  columns,
  ...options,
  deferrable: (deferrableOptions) =>
    makePrimaryKey(name, columns, { ...options, deferral: deferral(deferrableOptions) }),
  onConflict: (conflict) => makePrimaryKey(name, columns, { ...options, conflict }),
});

export const primaryKey = <const C extends Columns>(options: {
  readonly columns: C;
  readonly name?: string;
}): PrimaryKey<TableOf<C>> =>
  makePrimaryKey(Option.fromUndefinedOr(options.name), options.columns, {});

const makeUnique = <L extends string>(
  name: Option.Option<string>,
  columns: ReadonlyArray<KeyColumn>,
  nulls: Unique["nulls"],
  options: Options = {},
): Unique<L> => ({
  [TypeId]: phantom,
  _tag: "Unique",
  name,
  columns,
  nulls,
  ...options,
  nullsNotDistinct: () => makeUnique(name, columns, "not distinct", options),
  deferrable: (deferrableOptions) =>
    makeUnique(name, columns, nulls, { ...options, deferral: deferral(deferrableOptions) }),
  onConflict: (conflict) => makeUnique(name, columns, nulls, { ...options, conflict }),
});

/** What `unique(name)` returns: pick the columns with `on`. */
export interface UniqueBuilder {
  readonly on: <const C extends Columns>(...columns: C) => Unique<TableOf<C>>;
}

/**
 * A unique constraint over one or more columns:
 *
 *     Constraint.unique("follows_pair_key").on(t.followerId, t.followeeId)
 *     Constraint.unique().on(t.ownerId, t.slug).nullsNotDistinct()
 */
export const unique = (name?: string): UniqueBuilder => ({
  on: (...columns) => makeUnique(Option.fromUndefinedOr(name), columns, "distinct"),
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
  options: Options = {},
): Check<L> => ({
  [TypeId]: phantom,
  _tag: "Check",
  name,
  expression,
  ...options,
  notValid: () => check(name, expression, { ...options, unvalidated: true }),
});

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
}): ForeignKey<TableOf<C>> =>
  makeForeignKey({
    name: Option.fromUndefinedOr(options.name),
    columns: options.columns,
    foreignColumns: options.foreignColumns,
    onDelete: Option.fromUndefinedOr(options.onDelete),
    onUpdate: Option.fromUndefinedOr(options.onUpdate),
  });

const makeForeignKey = <L extends string>(
  fk: Pick<ForeignKey, "name" | "columns" | "foreignColumns" | "onDelete" | "onUpdate"> & Options,
): ForeignKey<L> => ({
  [TypeId]: phantom,
  _tag: "ForeignKey",
  ...fk,
  deferrable: (deferrableOptions) =>
    makeForeignKey({ ...fk, deferral: deferral(deferrableOptions) }),
  notValid: () => makeForeignKey({ ...fk, unvalidated: true }),
});

const makeExclude = <L extends string>(
  ex: Pick<Exclude, "name" | "using" | "elements" | "where"> & Options,
): Exclude<L> => ({
  [TypeId]: phantom,
  _tag: "Exclude",
  ...ex,
  deferrable: (deferrableOptions) => makeExclude({ ...ex, deferral: deferral(deferrableOptions) }),
});

/**
 * An exclusion constraint (Postgres): no two rows may match on every
 * element by its operator. With `btree_gist` for plain columns, no two
 * bookings of one room overlap:
 *
 *     Constraint.exclude("bookings_no_overlap", "gist").on([t.room, "="], [t.during, "&&"])
 *
 * `where` limits it to some rows. Unnamed, it gets Postgres's
 * `<table>_<columns>_excl`, when every element is a column.
 */
export const exclude = (name?: string, using = "gist"): ExcludeBuilder => ({
  on: (...elements) => {
    const named = Option.fromUndefinedOr(name);
    const base = makeExclude<any>({ name: named, using, elements, where: Option.none() });
    // SAFETY: the builder's constraint is typed by the elements' tables at the call site.
    return Object.assign(base, {
      where: (condition: AnyExpr) =>
        makeExclude<any>({ name: named, using, elements, where: Option.some(condition) }),
    }) as any;
  },
});

/** What `exclude(name, using)` returns: pick the elements with `on`. */
export interface ExcludeBuilder {
  readonly on: <L extends string>(
    ...elements: readonly [ExcludeElement<L>, ...Array<ExcludeElement<L>>]
  ) => ExcludeWhere<L>;
}

/** An exclusion constraint that can still be narrowed with `where`. */
export type ExcludeWhere<L extends string> = Exclude<L | PostgresOnly> & {
  readonly where: <W extends string>(condition: Expr<unknown, W>) => Exclude<L | W | PostgresOnly>;
};

export const isConstraint = (input: unknown): input is AnyConstraint =>
  Predicate.isObjectOrArray(input) && TypeId in input;

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

/** Options a constraint's snapshot carries, each left out when unset. */
export interface OptionsSnapshot {
  readonly deferrable?: "immediate" | "deferred";
  readonly notValid?: true;
  readonly onConflict?: ConflictResolution;
}

export type ConstraintSnapshot = OptionsSnapshot &
  (
    | {
        readonly type: "primaryKey";
        readonly name: string;
        readonly columns: ReadonlyArray<string>;
      }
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
      }
    | {
        readonly type: "exclude";
        readonly name: string;
        readonly using: string;
        readonly elements: ReadonlyArray<{
          readonly expression: string;
          readonly operator: string;
        }>;
        readonly where?: string;
      }
  );

const optionsSnapshot = (options: Options): OptionsSnapshot => ({
  ...definedKeys({
    deferrable: options.deferral,
    notValid: options.unvalidated ? (true as const) : undefined,
    onConflict: options.conflict,
  }),
});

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
  if (Array.isReadonlyArrayEmpty(columns))
    throw new DeclarationError({ message: `${label} on ${table} has no columns` });
  return columns.map((column) => {
    if (column.table !== table) {
      throw new DeclarationError({
        message: `${label} on ${table}: column ${column.table}.${column.name} is from another table`,
      });
    }
    return column.name;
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
): ConstraintSnapshot => ({
  ...snapshotFields(constraint, table, sqlName, dialect),
  ...optionsSnapshot(constraint),
});

const sqlExpr = (dialect: Dialect, anyExpr: AnyExpr) =>
  new Compiler(dialect, true).node(anyExpr.node, false);

const snapshotFields = (
  constraint: AnyConstraint,
  table: string,
  sqlName: string,
  dialect: Dialect,
): ConstraintSnapshot => {
  return Match.valueTags(constraint, {
    Exclude: (key): ConstraintSnapshot => {
      const columns = key.elements.map(([anyExpr]) =>
        Predicate.isTagged(anyExpr.node, "Column") ? anyExpr.node.name : undefined,
      );
      if (Option.isNone(key.name) && columns.some((column) => column === undefined)) {
        throw new DeclarationError({
          message: `An exclusion k on ${sqlName} over expressions needs a name`,
        });
      }
      return {
        type: "exclude",
        name: Option.getOrElse(key.name, () => `${sqlName}_${columns.join("_")}_excl`),
        using: key.using,
        elements: key.elements.map(([anyExpr, operator]) => ({
          expression: Predicate.isTagged(anyExpr.node, "Column")
            ? sqlExpr(dialect, anyExpr)
            : `(${sqlExpr(dialect, anyExpr)})`,
          operator,
        })),
        ...definedKeys({
          where: Option.getOrUndefined(
            Option.map(key.where, (anyExpr) => sqlExpr(dialect, anyExpr)),
          ),
        }),
      };
    },
    PrimaryKey: (key): ConstraintSnapshot => {
      const columns = columnNames(table, "Primary key", key.columns);
      return {
        type: "primaryKey",
        name: Option.getOrElse(key.name, () => defaultName(sqlName, "primaryKey", columns)),
        columns,
      };
    },
    Unique: (key): ConstraintSnapshot => {
      const columns = columnNames(table, "Unique k", key.columns);
      return {
        type: "unique",
        name: Option.getOrElse(key.name, () => defaultName(sqlName, "unique", columns)),
        columns,
        ...definedKeys({
          nullsNotDistinct: key.nulls === "not distinct" ? (true as const) : undefined,
        }),
      };
    },
    Check: (key): ConstraintSnapshot => {
      return {
        type: "check",
        name: key.name,
        expression: new Compiler(dialect, true).node(key.expression.node, false),
      };
    },
    ForeignKey: (key): ConstraintSnapshot => {
      const label = "Foreign key";
      const columns = columnNames(table, label, key.columns);
      const foreign = key.foreignColumns;
      if (foreign.length !== columns.length) {
        throw new DeclarationError({
          message: `${label} on ${sqlName} (${columns.join(", ")}) references ${foreign.length} columns`,
        });
      }
      const target = Array.getUnsafe(foreign, 0).table;
      const namespace = Array.getUnsafe(foreign, 0).namespace;
      return {
        type: "foreignKey",
        name: Option.getOrElse(key.name, () => defaultName(sqlName, "foreignKey", columns)),
        columns,
        references: {
          table: target,
          ...definedKeys({ namespace }),
          columns: columnNames(target, label, foreign),
        },
        ...definedKeys({
          onDelete: Option.getOrUndefined(key.onDelete),
          onUpdate: Option.getOrUndefined(key.onUpdate),
        }),
      };
    },
  });
};
