import * as Effect from "effect/Effect";
import type { MutableRow } from "../row.ts";
import * as Record from "effect/Record";
import * as Match from "effect/Match";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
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
import { type AnyExpr, bindTo, type Expr, isExpr, type Node, type Predicate } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import { renderSet, withDefaults, withSyncDefaults } from "./insert.ts";
import { writeKeys } from "./keys.ts";
import {
  type Plan,
  postgresOnly,
  preview,
  renderFields,
  renderTable,
  type SqlPreview,
} from "./plan.ts";
import {
  type Embedded,
  EmbedId,
  returningPlan,
  ReturningQuery,
  valueNodes,
  writeSources,
} from "./returning.ts";
import type { SelectionResult } from "./selection.ts";
import { mutationTarget, writeOf } from "./state.ts";
import type { NewSource, UpdateWith } from "./update.ts";

/**
 * The marker of `Postgres.mergeAction()`: an expression only a MERGE's
 * `returning` may use.
 */
export type MergeAction = "(merge_action)";

/** MERGE is Postgres syntax: no SQLite or portable table may be in it. */
export type PostgresMerge<F extends Table.AnyTable, T extends Table.AnyTable> = "postgres" extends
  | Table.Dialects<T>
  | Table.Dialects<F>
  ? "sqlite" extends Table.Dialects<T> | Table.Dialects<F>
    ? { readonly "MERGE is Postgres only": never }
    : unknown
  : { readonly "MERGE is Postgres only": never };

/** The target of `mergeInto`: a Postgres table. */
export type MergeTarget<T extends Table.AnyTable> =
  "postgres" extends Table.Dialects<T>
    ? "sqlite" extends Table.Dialects<T>
      ? { readonly "MERGE is Postgres only": never }
      : unknown
    : { readonly "MERGE is Postgres only": never };

/**
 * What `whenNotMatched().insert(...)` accepts: values, or expressions over
 * the source (`S`). The target has no row to read.
 */
export type MergeInsert<T extends Table.AnyTable, S extends string> = {
  readonly [K in keyof Table.Insert<T>]:
    | Table.Insert<T>[K]
    | Expr<NonNullable<Exclude<Table.Insert<T>[K], AnyExpr>>, S>;
};

export type MergeAct =
  | { readonly _tag: "Update"; readonly set: MutableRow }
  | { readonly _tag: "Insert"; readonly values: MutableRow }
  | { readonly _tag: "Delete" }
  | { readonly _tag: "Nothing" };

export interface MergeClause {
  readonly when: "MATCHED" | "NOT MATCHED" | "NOT MATCHED BY SOURCE";
  readonly and: Option.Option<Node>;
  readonly act: MergeAct;
}

export interface MergeState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly source: Table.AnyTable;
  readonly on: Node;
  readonly clauses: ReadonlyArray<MergeClause>;
}

/** The merge with its `INSERT` clauses' application-side defaults run. */
export const resolveMerge = (mergeState: MergeState): Effect.Effect<MergeState> =>
  Effect.map(
    Effect.forEach(
      mergeState.clauses,
      (clause) =>
        clause.act._tag === "Insert"
          ? Effect.map(
              withDefaults(mergeState.table, clause.act.values),
              (values): MergeClause => ({
                ...clause,
                act: { _tag: "Insert", values },
              }),
            )
          : Effect.succeed(clause),
      { concurrency: 1 },
    ),
    (clauses) => ({ ...mergeState, clauses }),
  );

/** `INSERT (a, b) VALUES (x, y)`, with application-side defaults applied. */
export const renderMergeInsert = (
  compiler: Compiler,
  table: Table.AnyTable,
  values: MutableRow,
) => {
  const tableMeta = Table.meta(table);
  const row = withSyncDefaults(table, values);
  const columns = Record.values(tableMeta.columns).filter((col) => row[col.key] !== undefined);
  if (Array.isReadonlyArrayEmpty(columns)) return "INSERT DEFAULT VALUES";
  const exprs = columns.map((col) => {
    const rowEntry = row[col.key];
    return compiler.node(isExpr(rowEntry) ? rowEntry.node : bindTo(col, rowEntry), true);
  });
  return `INSERT (${columns.map((col) => compiler.quote(col.name)).join(", ")}) VALUES (${exprs.join(", ")})`;
};

export const renderMergeAct = (compiler: Compiler, table: Table.AnyTable, act: MergeAct): string =>
  Match.valueTags(act, {
    Update: (update) => `UPDATE SET ${renderSet(compiler, table, update.set, true)}`,
    Insert: (insert) => renderMergeInsert(compiler, table, insert.values),
    Delete: () => "DELETE",
    Nothing: () => "DO NOTHING",
  });

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
export const renderMerge = (
  compiler: Compiler,
  mergeState: MergeState,
  returning?: Plan,
): string => {
  postgresOnly(compiler, "MERGE statements");
  let sql = `MERGE INTO ${renderTable(compiler, mergeState.table)} USING ${renderTable(compiler, mergeState.source)} ON ${compiler.node(mergeState.on, true)}`;
  Array.forEach(mergeState.clauses, (clause) => {
    sql += ` WHEN ${clause.when}`;
    if (Option.isSome(clause.and)) sql += ` AND ${compiler.node(clause.and.value, true)}`;
    sql += ` THEN ${renderMergeAct(compiler, mergeState.table, clause.act)}`;
  });
  if (returning) sql += ` RETURNING ${renderFields(compiler, returning, true)}`;
  return sql;
};

export const compileMerge =
  (mergeState: MergeState, returning?: Plan) =>
  (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect);
    return compiler.done(renderMerge(compiler, mergeState, returning));
  };

export const mergeSources = (mergeState: MergeState) =>
  Array.dedupe([
    ...writeSources(mergeState.table, [
      mergeState.on,
      ...mergeState.clauses.flatMap((cl) => [
        ...Option.toArray(cl.and),
        ...(cl.act._tag === "Update"
          ? valueNodes(cl.act.set)
          : cl.act._tag === "Insert"
            ? valueNodes(cl.act.values)
            : []),
      ]),
    ]),
    ...(Table.meta(mergeState.source).sqlName === ""
      ? []
      : [Table.qualifiedName(mergeState.source)]),
  ]);

/** A MERGE changes rows it can't name ahead of time: the whole table. */
export const mergeKeys = (mergeState: MergeState): Keys => writeKeys(mergeState.table);

export const addClause = (mergeState: MergeState, clause: MergeClause) =>
  new MergeQuery<any, any>({ ...mergeState, clauses: [...mergeState.clauses, clause] });

/** Not runnable yet: add a `WHEN` clause. */
export class MergeUsing<T extends Table.AnyTable, S extends string> {
  constructor(protected readonly state: MergeState) {}
  /**
   * `WHEN MATCHED [AND condition] THEN ...`: for a target row the source
   * matches. `condition` may read both.
   */
  whenMatched(condition?: Predicate<Table.Scope<T> | S>): MergeMatched<T, S> {
    return new MergeMatched(this.state, "MATCHED", Option.fromUndefinedOr(condition?.node));
  }
  /**
   * `WHEN NOT MATCHED [AND condition] THEN ...`: for a source row that
   * matches no target row. `condition` may read only the source.
   */
  whenNotMatched(condition?: Predicate<S>): MergeNotMatched<T, S> {
    return new MergeNotMatched(this.state, Option.fromUndefinedOr(condition?.node));
  }
  /**
   * `WHEN NOT MATCHED BY SOURCE [AND condition] THEN ...` (Postgres 17+):
   * for a target row no source row matches. `condition` may read only the
   * target.
   */
  whenNotMatchedBySource(condition?: Predicate<Table.Scope<T>>): MergeMatched<T, S, never> {
    return new MergeMatched(
      this.state,
      "NOT MATCHED BY SOURCE",
      Option.fromUndefinedOr(condition?.node),
    );
  }
}

/**
 * What to do with a target row: `update`, `delete` or `doNothing`. `V` is
 * what `update` may read besides the target: the source, unless the row
 * matched none.
 */
export class MergeMatched<T extends Table.AnyTable, S extends string, V extends string = S> {
  constructor(
    private readonly state: MergeState,
    private readonly when: "MATCHED" | "NOT MATCHED BY SOURCE",
    private readonly and: Option.Option<Node>,
  ) {}
  /** `THEN UPDATE SET ...`: values, or expressions over the target and the source. */
  update(values: UpdateWith<T, V>): MergeQuery<T, S> {
    return addClause(this.state, {
      when: this.when,
      and: this.and,
      act: { _tag: "Update", set: values },
    });
  }
  /** `THEN DELETE`. */
  delete(): MergeQuery<T, S> {
    return addClause(this.state, { when: this.when, and: this.and, act: { _tag: "Delete" } });
  }
  /** `THEN DO NOTHING`. */
  doNothing(): MergeQuery<T, S> {
    return addClause(this.state, { when: this.when, and: this.and, act: { _tag: "Nothing" } });
  }
}

/** What to do with an unmatched source row: `insert` or `doNothing`. */
export class MergeNotMatched<T extends Table.AnyTable, S extends string> {
  constructor(
    private readonly state: MergeState,
    private readonly and: Option.Option<Node>,
  ) {}
  /**
   * `THEN INSERT (...) VALUES (...)`: values, or expressions over the
   * source. With no columns given, `INSERT DEFAULT VALUES`.
   */
  insert(values: MergeInsert<T, S>): MergeQuery<T, S> {
    return addClause(this.state, {
      when: "NOT MATCHED",
      and: this.and,
      act: { _tag: "Insert", values },
    });
  }
  /** `THEN DO NOTHING`. */
  doNothing(): MergeQuery<T, S> {
    return addClause(this.state, { when: "NOT MATCHED", and: this.and, act: { _tag: "Nothing" } });
  }
}

/** A selection `returning` accepts: the target's columns, and `Postgres.mergeAction()`. */
export type MergeReturning<T extends Table.AnyTable> = globalThis.Record<
  string,
  Expr<any, Table.Scope<T> | MergeAction>
>;

/**
 * `MERGE INTO target USING source ON ... WHEN ...` (Postgres 15+): insert,
 * update or delete target rows by how they match the source's. Clauses are
 * tried in order; the first whose condition holds acts.
 */
export class MergeQuery<T extends Table.AnyTable, S extends string> extends Effectable.Class<
  void,
  SqlError | EncodeError | ConstraintViolation,
  never
> {
  constructor(private readonly state: MergeState) {
    super();
  }
  /** Another `WHEN MATCHED` clause, tried after the ones before it. */
  whenMatched(condition?: Predicate<Table.Scope<T> | S>): MergeMatched<T, S> {
    return new MergeMatched(this.state, "MATCHED", Option.fromUndefinedOr(condition?.node));
  }
  /** Another `WHEN NOT MATCHED` clause, tried after the ones before it. */
  whenNotMatched(condition?: Predicate<S>): MergeNotMatched<T, S> {
    return new MergeNotMatched(this.state, Option.fromUndefinedOr(condition?.node));
  }
  /** Another `WHEN NOT MATCHED BY SOURCE` clause (Postgres 17+). */
  whenNotMatchedBySource(condition?: Predicate<Table.Scope<T>>): MergeMatched<T, S, never> {
    return new MergeMatched(
      this.state,
      "NOT MATCHED BY SOURCE",
      Option.fromUndefinedOr(condition?.node),
    );
  }
  /**
   * `RETURNING ...` (Postgres 17+): the target's rows as each action left
   * them (a deleted row as it was). `Postgres.mergeAction()` says which
   * action ran.
   */
  returning(): ReturningQuery<Table.Select<T>, Table.Dialects<T>>;
  returning<const R extends MergeReturning<T>>(
    selection: R,
  ): ReturningQuery<SelectionResult<R, never>, Table.Dialects<T>>;
  returning(selection?: globalThis.Record<string, AnyExpr>): ReturningQuery<any, any, any> {
    return new ReturningQuery(
      this.state.conn,
      this.state.table,
      mutationTarget("MERGE", this.state.table),
      (plan) => (compiler) => renderMerge(compiler, this.state, plan),
      returningPlan(this.state.table, selection),
      mergeKeys(this.state),
      writeOf(this.state.table),
      mergeSources(this.state),
      Effect.map(
        resolveMerge(this.state),
        (mergeState) => (plan) => (compiler) => renderMerge(compiler, mergeState, plan),
      ),
    );
  }
  /** @internal */
  [EmbedId](): Embedded {
    return {
      kind: "merge",
      sql: (dialect) => inlineSql(compileMerge(this.state)(dialect), dialect),
      fields: [],
      sources: mergeSources(this.state),
    };
  }
  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return Effect.flatMap(resolveMerge(this.state), (mergeState) =>
      executeRaw(
        mergeState.conn,
        mutationTarget("MERGE", mergeState.table),
        compileMerge(mergeState),
        writeOf(mergeState.table),
      ).pipe(
        classify(mergeState.conn.dialect, [mergeState.table]),
        Effect.andThen(invalidate(mergeState.conn, mergeKeys(mergeState))),
      ),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileMerge(this.state)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` ``. Effectful, because parameters are encoded with their
   * columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(resolveMerge(this.state), (mergeState) =>
      toFragment(compileMerge(mergeState)(mergeState.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.map(resolveMerge(this.state), (mergeState) => ({
      conn: mergeState.conn,
      compiled: compileMerge(mergeState)(mergeState.conn.dialect),
      decode: () => Effect.void,
      keys: mergeKeys(mergeState),
      table: mergeState.table,
      writes: Table.meta(mergeState.table).sqlName,
    }));
  }
}

/** Not runnable yet: name the source with `.using(source, on)`. */
export class MergeBuilder<T extends Table.AnyTable> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
  ) {}
  /**
   * `USING source ON condition`: the rows to match against the target's. A
   * table, or a subquery `.as(name)`.
   *
   *     db.mergeInto(stock)
   *       .using(deliveries, eq(stock.item, deliveries.item))
   *       .whenMatched().update({ qty: add(stock.qty, deliveries.qty) })
   *       .whenNotMatched().insert({ item: deliveries.item, qty: deliveries.qty })
   */
  using<F extends Table.AnyTable>(
    source: F & NewSource<F, T, never> & PostgresMerge<F, T>,
    on: Predicate<Table.Scope<T> | Table.Scope<F>>,
  ): MergeUsing<T, Table.Scope<F>> {
    return new MergeUsing({
      conn: this.conn,
      table: this.table,
      source,
      on: on.node,
      clauses: [],
    });
  }
}
