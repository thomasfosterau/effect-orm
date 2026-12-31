import * as Effect from "effect/Effect";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import type { MutableRow } from "../row.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import { isString, isTagged } from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Effectable from "effect/Effectable";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import {
  type BatchStep,
  BatchStepId,
  type Connection,
  type EncodeError,
  executeRaw,
  invalidate,
  type Keys,
  toFragment,
} from "../../Connection.ts";
import { classify, type ConstraintViolation } from "../../DatabaseError.ts";
import { type Compiled, Compiler, type Dialect, inlineSql } from "../../Dialect.ts";
import {
  type AnyExpr,
  bindTo,
  type Expr,
  isExpr,
  make as makeExpr,
  type Node,
  param,
  type Predicate,
  raw,
  type Subquery,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import { writeKeys } from "./keys.ts";
import {
  isFlatSelection,
  type Plan,
  planSelection,
  postgresOnly,
  preview,
  quoteTable,
  renderFields,
  type SqlPreview,
} from "./plan.ts";
import {
  type Embedded,
  EmbedId,
  returningKeys,
  returningPlan,
  ReturningQuery,
  valueNodes,
  writeSources,
} from "./returning.ts";
import type { Selection, SelectionResult, Unbound } from "./selection.ts";
import {
  cteWrites,
  InsertSourceId,
  type InsertSourceState,
  mutationTarget,
  outerJoined,
  renderSelect,
  renderWith,
  type SelectState,
  subqueryNode,
  writeOf,
} from "./state.ts";

export type ColumnsOf<T extends Table.AnyTable> = Table.Columns<T>;
export type ReturningSelection<T extends Table.AnyTable> = globalThis.Record<
  string,
  Expr<any, Table.Scope<T>>
>;

/**
 * SQLite's conflict resolution for one statement (`INSERT OR REPLACE`,
 * `UPDATE OR IGNORE`...): what to do when a row breaks a UNIQUE, NOT NULL,
 * CHECK or PRIMARY KEY constraint.
 */
export type SqliteConflictAction = "abort" | "fail" | "ignore" | "replace" | "rollback";

export type SqliteOnlyWrite<T extends Table.AnyTable, What extends string> =
  "sqlite" extends Table.Dialects<T>
    ? "postgres" extends Table.Dialects<T>
      ? { readonly [K in `${What} is SQLite only`]: never }
      : unknown
    : { readonly [K in `${What} is SQLite only`]: never };

/** `ON CONFLICT ON CONSTRAINT name` (Postgres): a constraint, by name, as an upsert's target. */
export interface ConstraintTarget {
  readonly constraint: string;
}

/** What an upsert's `target` takes: columns, or (Postgres) a constraint's name. */
export type UpsertTarget<T extends Table.AnyTable> =
  | ColumnOf<T>
  | ReadonlyArray<ColumnOf<T>>
  | ("postgres" extends Table.Dialects<T>
      ? "sqlite" extends Table.Dialects<T>
        ? never
        : ConstraintTarget
      : never);

export const sqliteOr = (compiler: Compiler, what: string, or?: SqliteConflictAction) => {
  if (or === undefined) return "";
  if (compiler.dialect.name !== "sqlite")
    throw new DeclarationError({ message: `${what} is not supported on ${compiler.dialect.name}` });
  return ` OR ${or.toUpperCase()}`;
};

export interface ConflictTarget {
  readonly target: ReadonlyArray<string>;
  /** `ON CONFLICT ON CONSTRAINT name` (Postgres), instead of `target`. */
  readonly constraint?: string;
  /** The predicate of a partial unique index the target matches. */
  readonly targetWhere: Option.Option<Node>;
}

export type OnConflict =
  | ({ readonly _tag: "Nothing" } & ConflictTarget)
  | ({
      readonly _tag: "Update";
      readonly set: MutableRow;
      readonly setWhere: Option.Option<Node>;
    } & ConflictTarget);

export interface InsertState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly rows: ReadonlyArray<MutableRow>;
  /** `INSERT ... SELECT`: the query whose rows are inserted, instead of `rows`. */
  readonly select?: SelectState;
  readonly onConflict?: OnConflict;
  /** `INSERT OR ...` (SQLite). */
  readonly or?: SqliteConflictAction;
}

export const insertInto = (compiler: Compiler, insertState: InsertState) =>
  `INSERT${sqliteOr(compiler, "INSERT OR ...", insertState.or)} INTO ${quoteTable(compiler, insertState.table)}`;

export const hasAppDefault = (col: Table.AnyColumn): boolean =>
  col.config.defaultFn !== undefined || col.config.defaultEffect !== undefined;

/**
 * `row` with the table's application-side defaults filled in, run in the
 * caller's fiber when the statement runs: `defaultFn`s and `defaultEffect`s.
 */
export const withDefaults = (table: Table.AnyTable, row: MutableRow): Effect.Effect<MutableRow> => {
  const missing = Record.values(Table.meta(table).columns).filter(
    (col) => row[col.key] === undefined && hasAppDefault(col),
  );
  if (Array.isReadonlyArrayEmpty(missing)) return Effect.succeed(row);
  return Effect.map(
    Effect.forEach(
      missing,
      (col) => col.config.defaultEffect ?? Effect.sync(() => col.config.defaultFn?.()),
      { concurrency: 1 },
    ),
    (values) => ({
      ...row,
      ...Record.fromEntries(missing.map((col, index) => [col.key, values[index]] as const)),
    }),
  );
};

/**
 * `row` with its `defaultFn`s filled in, for a statement rendered outside
 * an effect (`toSQL()`, a function body). Effectful defaults are left out.
 */
export const withSyncDefaults = (table: Table.AnyTable, row: MutableRow) => ({
  ...row,
  ...Record.fromEntries(
    Array.filterMap(Record.values(Table.meta(table).columns), (col) =>
      row[col.key] === undefined && col.config.defaultFn
        ? Result.succeed([col.key, col.config.defaultFn()] as const)
        : Result.failVoid,
    ),
  ),
});

/** The insert with every row's application-side defaults run. */
export const resolveInsert = (insertState: InsertState): Effect.Effect<InsertState> =>
  insertState.select || Array.isReadonlyArrayEmpty(insertState.rows)
    ? Effect.succeed(insertState)
    : Effect.map(
        Effect.forEach(insertState.rows, (row) => withDefaults(insertState.table, row), {
          concurrency: 1,
        }),
        (rows) => ({ ...insertState, rows }),
      );

/**
 * The query of `insert(table).select(query)`, its fields keyed by the
 * table's columns: an explicit flat selection, or a lone table's columns.
 * Fields are rendered with `node`, not `selectNode` (a `jsonb` value goes
 * into a `jsonb` column as is, not as text).
 */
export const insertSelection = (selectState: SelectState): globalThis.Record<string, AnyExpr> => {
  const selection: Selection = Option.getOrElse(selectState.selection, () =>
    Array.isReadonlyArrayEmpty(selectState.joins) ? Table.meta(selectState.from).columns : {},
  );
  if (Array.isReadonlyArrayEmpty(Record.keys(selection)) || !isFlatSelection(selection))
    throw new DeclarationError({
      message: "insert(...).select(query) needs a flat selection: select({ a: t.a, ... })",
    });
  return Record.fromEntries(
    Record.toEntries(selection).map(([key, selectionField]) => {
      // SAFETY: `insertSelection` is only called with selections of expressions.
      const { selectNode: _, ...expr } = selectionField as AnyExpr;
      return [key, expr];
    }),
  );
};

export const renderInsertSelect = (
  compiler: Compiler,
  insertState: InsertState,
  select: SelectState,
): string => {
  const tableMeta = Table.meta(insertState.table);
  const selection = insertSelection(select);
  const columns = Record.keys(selection).map((key) => {
    const col = tableMeta.columns[key];
    if (!col)
      throw new DeclarationError({ message: `${key} is not a column of ${tableMeta.sqlName}` });
    return col;
  });
  Array.forEach(Record.values(tableMeta.columns), (col) => {
    if (hasAppDefault(col) && !(col.key in selection))
      throw new DeclarationError({
        message: `insert(${tableMeta.sqlName}).select(...) can't run ${col.key}'s ${col.config.defaultEffect ? "defaultEffect" : "defaultFn"} in the database: select a value for it`,
      });
  });
  // SQLite parses `SELECT ... FROM t ON CONFLICT` as a join unless the
  // SELECT has a WHERE: add `WHERE true`, as its docs advise.
  const where =
    insertState.onConflict &&
    compiler.dialect.name === "sqlite" &&
    Array.isReadonlyArrayEmpty(select.where)
      ? [raw("true")]
      : select.where;
  const state: SelectState = { ...select, selection: Option.some(selection), where };
  const plan = planSelection(selection, outerJoined(state));
  // The query's WITH goes before INSERT: Postgres allows a data-modifying
  // CTE only at the top level.
  return `${renderWith(compiler, state)}${insertInto(compiler, insertState)} (${columns.map((col) => compiler.quote(col.name)).join(", ")}) ${renderSelect(compiler, state, plan)}`;
};

/**
 * Render `SET a = ?, b = expr` for update and upsert. Upserts qualify the
 * column references in expressions: in `ON CONFLICT DO UPDATE` Postgres has
 * both the target row and `excluded` in scope, so a bare name is ambiguous.
 */
export const renderSet = (
  compiler: Compiler,
  table: Table.AnyTable,
  values: MutableRow,
  qualify = false,
) => {
  const cols = Table.meta(table).columns;
  const parts: globalThis.Array<string> = [];
  Array.forEach(Record.toEntries(values), ([key, value]) => {
    const col = cols[key];
    if (!col || value === undefined) return;
    const rhs = isExpr(value) ? value.node : bindTo(col, value);
    parts.push(`${compiler.quote(col.name)} = ${compiler.node(rhs, qualify)}`);
  });
  if (Array.isReadonlyArrayEmpty(parts))
    throw new DeclarationError({ message: `Empty SET for table ${Table.meta(table).sqlName}` });
  return parts.join(", ");
};

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
export const renderInsert = (
  compiler: Compiler,
  insertState: InsertState,
  returning?: Plan,
): string => {
  let sql = insertState.select
    ? renderInsertSelect(compiler, insertState, insertState.select)
    : insertValues(compiler, insertState);
  if (insertState.onConflict) {
    const oc = insertState.onConflict;
    let target = oc.target.length
      ? ` (${oc.target.map((text) => compiler.quote(text)).join(", ")})`
      : "";
    if (oc.constraint !== undefined) {
      postgresOnly(compiler, "ON CONFLICT ON CONSTRAINT targets");
      target = ` ON CONSTRAINT ${compiler.quote(oc.constraint)}`;
    }
    if (Option.isSome(oc.targetWhere))
      target += ` WHERE ${compiler.node(oc.targetWhere.value, false)}`;
    sql += isTagged(oc, "Nothing")
      ? ` ON CONFLICT${target} DO NOTHING`
      : ` ON CONFLICT${target} DO UPDATE SET ${renderSet(compiler, insertState.table, oc.set, true)}${Option.match(oc.setWhere, { onNone: () => "", onSome: (node) => ` WHERE ${compiler.node(node)}` })}`;
  }
  if (returning) sql += ` RETURNING ${renderFields(compiler, returning, false)}`;
  return sql;
};

export const compileInsert =
  (insertState: InsertState, returning?: Plan) =>
  (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect);
    return compiler.done(renderInsert(compiler, insertState, returning));
  };

/** `INSERT INTO t (...) VALUES (...), ...` (or `DEFAULT VALUES`). */
export const insertValues = (compiler: Compiler, insertState: InsertState): string => {
  const dialect = compiler.dialect;
  const tableMeta = Table.meta(insertState.table);
  // Apply application-side defaults first (when the statement runs, the
  // rows already hold them), then pick every column some row provides.
  const rows = insertState.rows.map((row) => withSyncDefaults(insertState.table, row));
  const columns = Record.values(tableMeta.columns).filter((col) =>
    rows.some((row) => row[col.key] !== undefined),
  );
  // A row that omits a column another row provides gets that column's default.
  // SQLite has no `DEFAULT` keyword inside VALUES, so defaults are inlined there
  // (an omitted INTEGER PRIMARY KEY given NULL is still assigned a rowid).
  const fill = (col: Table.AnyColumn): string => {
    if (dialect.defaultInValues) return "DEFAULT";
    if (col.config.defaultValue)
      return compiler.node(param(col.config.defaultValue.value, col.schema));
    if (col.config.defaultSql) return col.config.defaultSql;
    return "NULL";
  };
  const values = rows.map(
    (row) =>
      `(${columns
        .map((col) => {
          const rowEntry = row[col.key];
          return rowEntry === undefined
            ? fill(col)
            : compiler.node(isExpr(rowEntry) ? rowEntry.node : param(rowEntry, col.schema));
        })
        .join(", ")})`,
  );
  return Array.isReadonlyArrayEmpty(columns)
    ? `${insertInto(compiler, insertState)} DEFAULT VALUES`
    : `${insertInto(compiler, insertState)} (${columns.map((col) => compiler.quote(col.name)).join(", ")}) VALUES ${values.join(", ")}`;
};

export type ColumnOf<T extends Table.AnyTable> = ColumnsOf<T>[keyof ColumnsOf<T>];

export const insertSources = (insertState: InsertState) =>
  writeSources(insertState.table, [
    ...(insertState.select
      ? [
          subqueryNode(
            insertState.select,
            planSelection(insertSelection(insertState.select), MutableHashSet.empty()),
          ),
        ]
      : []),
    ...insertState.rows.flatMap(valueNodes),
    ...(insertState.onConflict?._tag === "Update" ? valueNodes(insertState.onConflict.set) : []),
    ...(insertState.onConflict?._tag === "Update"
      ? Option.toArray(insertState.onConflict.setWhere)
      : []),
  ]);

export const insertKeys = (insertState: InsertState): Keys => {
  // Rows from a query: which keys they have is unknown, so the whole table
  // changes, and so do the tables its data-modifying CTEs write.
  if (insertState.select)
    return Array.dedupe([Table.qualifiedName(insertState.table), ...cteWrites(insertState.select)]);
  const ids = Option.filter(
    Option.map(Table.primaryKey(insertState.table), (pk) =>
      insertState.rows.map((row) => row[pk.key]),
    ),
    (pinned) => pinned.every((id) => id !== undefined && id !== null),
  );
  return writeKeys(insertState.table, ids);
};

export class InsertQuery<
  T extends Table.AnyTable,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<void, SqlError | EncodeError | ConstraintViolation, Unbound<B>> {
  constructor(private readonly state: InsertState) {
    super();
  }

  /**
   * `INSERT OR REPLACE`, `INSERT OR IGNORE`... (SQLite): how a row that breaks
   * a constraint is handled. `"replace"` deletes the rows it conflicts with
   * first (SQLite's `REPLACE INTO`); `"ignore"` skips it.
   */
  or(
    this: InsertQuery<T, B> & SqliteOnlyWrite<T, "INSERT OR ...">,
    action: SqliteConflictAction,
  ): InsertQuery<T, B> {
    return new InsertQuery({ ...this.state, or: action });
  }

  /**
   * `ON CONFLICT DO NOTHING`. `where` is the predicate of the partial unique
   * index `target` names (Drizzle's `where`; `targetWhere` in `onConflictDoUpdate`).
   */
  onConflictDoNothing(options?: {
    readonly target?: UpsertTarget<T>;
    readonly where?: Predicate<Table.Scope<T>>;
  }): InsertQuery<T, B> {
    return new InsertQuery({
      ...this.state,
      onConflict: {
        _tag: "Nothing",
        ...conflictTarget(options?.target),
        targetWhere: Option.fromUndefinedOr(options?.where?.node),
      },
    });
  }

  /**
   * Upsert. Use `excluded(column)` to refer to the row that failed to insert.
   * `target` is the columns of a unique index or, on Postgres, a constraint
   * by name: `{ constraint: "users_email_key" }`.
   *
   * - `targetWhere`: the predicate of the partial unique index `target` names.
   * - `setWhere`: update only the conflicting rows it holds for, e.g. only
   *   when the incoming row is newer: `gt(excluded(t.updatedAt), t.updatedAt)`.
   *   The others are left as they are (and are not returned).
   */
  onConflictDoUpdate(options: {
    readonly target: UpsertTarget<T>;
    readonly targetWhere?: Predicate<Table.Scope<T>>;
    readonly set: Table.Update<T>;
    readonly setWhere?: Predicate<Table.Scope<T>>;
  }): InsertQuery<T, B> {
    return new InsertQuery({
      ...this.state,
      onConflict: {
        _tag: "Update",
        ...conflictTarget(options.target),
        targetWhere: Option.fromUndefinedOr(options.targetWhere?.node),
        set: options.set,
        setWhere: Option.fromUndefinedOr(options.setWhere?.node),
      },
    });
  }

  returning(): ReturningQuery<Table.Select<T>, Table.Dialects<T>, B>;
  returning<const S extends ReturningSelection<T>>(
    selection: S,
  ): ReturningQuery<SelectionResult<S, never>, Table.Dialects<T>, B>;
  returning(selection?: globalThis.Record<string, AnyExpr>): ReturningQuery<any, any, any> {
    return new ReturningQuery(
      this.state.conn,
      this.state.table,
      mutationTarget("INSERT", this.state.table),
      (plan) => (compiler) => renderInsert(compiler, this.state, plan),
      returningPlan(this.state.table, selection),
      returningKeys(this.state.table, insertKeys(this.state), selection),
      writeOf(this.state.table),
      insertSources(this.state),
      Effect.map(
        resolveInsert(this.state),
        (insertState) => (plan) => (compiler) => renderInsert(compiler, insertState, plan),
      ),
    );
  }

  /** @internal */
  [EmbedId](): Embedded {
    return {
      kind: "insert",
      sql: (dialect) => inlineSql(compileInsert(this.state)(dialect), dialect),
      fields: [],
      sources: insertSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return Effect.flatMap(resolveInsert(this.state), (insertState) =>
      executeRaw(
        insertState.conn,
        mutationTarget("INSERT", insertState.table),
        compileInsert(insertState),
        writeOf(insertState.table),
      ).pipe(
        classify(insertState.conn.dialect, [insertState.table]),
        Effect.andThen(invalidate(insertState.conn, insertKeys(insertState))),
      ),
    );
  }

  /** The SQL, as a preview: `defaultFn`s run, `defaultEffect`s are left out. */
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileInsert(this.state)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(resolveInsert(this.state), (insertState) =>
      toFragment(compileInsert(insertState)(insertState.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.map(resolveInsert(this.state), (insertState) => ({
      conn: insertState.conn,
      compiled: compileInsert(insertState)(insertState.conn.dialect),
      decode: () => Effect.void,
      keys: insertKeys(insertState),
      table: insertState.table,
      writes: Table.meta(insertState.table).sqlName,
    }));
  }
}

export const conflictTarget = (
  target?: Table.AnyColumn | ReadonlyArray<Table.AnyColumn> | ConstraintTarget,
): Pick<ConflictTarget, "target" | "constraint"> =>
  // SAFETY: what is left of the union is one column.
  target === undefined
    ? { target: [] }
    : globalThis.Array.isArray(target)
      ? { target: target.map((value) => value.name) }
      : "constraint" in target && isString(target.constraint)
        ? { target: [], constraint: target.constraint }
        : { target: [(target as Table.AnyColumn).name] };

export class InsertBuilder<T extends Table.AnyTable> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
  ) {}
  values(rows: Table.Insert<T> | ReadonlyArray<Table.Insert<T>>): InsertQuery<T> {
    // SAFETY: rows to insert are records of column keys.
    const list = (globalThis.Array.isArray(rows) ? rows : [rows]) as ReadonlyArray<MutableRow>;
    return new InsertQuery({
      conn: this.conn,
      table: this.table,
      rows: list,
    });
  }
  /**
   * `INSERT INTO t (...) SELECT ...`: insert the rows of a select, whose
   * fields are named and typed like the table's columns (required ones
   * included). A select of a lone table's whole rows works too.
   *
   *     db.insert(archive).select(
   *       db.select({ id: posts.id, title: posts.title }).from(posts).where(lt(posts.at, cutoff)),
   *     )
   */
  select<R extends Table.Insert<T>>(query: InsertSource<R> & ExactInsert<R, T>): InsertQuery<T> {
    return new InsertQuery({
      conn: this.conn,
      table: this.table,
      rows: [],
      select: query[InsertSourceId]().state,
    });
  }
}

/**
 * A select query `insert(table).select(...)` accepts: uncorrelated, with
 * every table it reads in FROM, and its rows of type `R`.
 */
export interface InsertSource<out R> extends Subquery<R, never> {
  readonly [InsertSourceId]: () => InsertSourceState;
}

/** Rejects fields that are not columns of the table. */
export type ExactInsert<R, T extends Table.AnyTable> = [
  Exclude<keyof R, keyof Table.Insert<T>>,
] extends [never]
  ? unknown
  : { readonly "Not a column of the table": Exclude<keyof R, keyof Table.Insert<T>> };

/** In `onConflictDoUpdate`, the value that was proposed for insertion. */
export const excluded = <T, N extends string>(
  column: Table.Column<N, any, any, any, any, any, any, any> & Expr<T, N>,
): Expr<T, N> => makeExpr(raw(`excluded."${column.name.replace(/"/g, '""')}"`), column.schema);
