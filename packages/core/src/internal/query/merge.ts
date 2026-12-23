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
export const resolveMerge = (s: MergeState): Effect.Effect<MergeState> =>
  Effect.map(
    Effect.forEach(
      s.clauses,
      (clause) =>
        clause.act._tag === "Insert"
          ? Effect.map(withDefaults(s.table, clause.act.values), (values): MergeClause => ({
              ...clause,
              act: { _tag: "Insert", values },
            }))
          : Effect.succeed(clause),
      { concurrency: 1 },
    ),
    (clauses) => ({ ...s, clauses }),
  );

/** `INSERT (a, b) VALUES (x, y)`, with application-side defaults applied. */
export const renderMergeInsert = (c: Compiler, table: Table.AnyTable, values: MutableRow) => {
  const m = Table.meta(table);
  const row = withSyncDefaults(table, values);
  const columns = Record.values(m.columns).filter((col) => row[col.key] !== undefined);
  if (Array.isReadonlyArrayEmpty(columns)) return "INSERT DEFAULT VALUES";
  const exprs = columns.map((col) => {
    const v = row[col.key];
    return c.node(isExpr(v) ? v.node : bindTo(col, v), true);
  });
  return `INSERT (${columns.map((col) => c.quote(col.name)).join(", ")}) VALUES (${exprs.join(", ")})`;
};

export const renderMergeAct = (c: Compiler, table: Table.AnyTable, act: MergeAct): string =>
  Match.valueTags(act, {
    Update: (a) => `UPDATE SET ${renderSet(c, table, a.set, true)}`,
    Insert: (a) => renderMergeInsert(c, table, a.values),
    Delete: () => "DELETE",
    Nothing: () => "DO NOTHING",
  });

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
export const renderMerge = (c: Compiler, s: MergeState, returning?: Plan): string => {
  postgresOnly(c, "MERGE statements");
  let sql = `MERGE INTO ${renderTable(c, s.table)} USING ${renderTable(c, s.source)} ON ${c.node(s.on, true)}`;
  Array.forEach(s.clauses, (clause) => {
    sql += ` WHEN ${clause.when}`;
    if (Option.isSome(clause.and)) sql += ` AND ${c.node(clause.and.value, true)}`;
    sql += ` THEN ${renderMergeAct(c, s.table, clause.act)}`;
  });
  if (returning) sql += ` RETURNING ${renderFields(c, returning, true)}`;
  return sql;
};

export const compileMerge =
  (s: MergeState, returning?: Plan) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect);
    return c.done(renderMerge(c, s, returning));
  };

export const mergeSources = (s: MergeState) =>
  Array.dedupe([
    ...writeSources(s.table, [
      s.on,
      ...s.clauses.flatMap((cl) => [
        ...Option.toArray(cl.and),
        ...(cl.act._tag === "Update"
          ? valueNodes(cl.act.set)
          : cl.act._tag === "Insert"
            ? valueNodes(cl.act.values)
            : []),
      ]),
    ]),
    ...(Table.meta(s.source).sqlName === "" ? [] : [Table.qualifiedName(s.source)]),
  ]);

/** A MERGE changes rows it can't name ahead of time: the whole table. */
export const mergeKeys = (s: MergeState): Keys => writeKeys(s.table);

export const addClause = (s: MergeState, clause: MergeClause) =>
  new MergeQuery<any, any>({ ...s, clauses: [...s.clauses, clause] });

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
      (plan) => (c) => renderMerge(c, this.state, plan),
      returningPlan(this.state.table, selection),
      mergeKeys(this.state),
      writeOf(this.state.table),
      mergeSources(this.state),
      Effect.map(resolveMerge(this.state), (s) => (plan) => (c) => renderMerge(c, s, plan)),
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
    return Effect.flatMap(resolveMerge(this.state), (s) =>
      executeRaw(s.conn, mutationTarget("MERGE", s.table), compileMerge(s), writeOf(s.table)).pipe(
        classify(s.conn.dialect, [s.table]),
        Effect.andThen(invalidate(s.conn, mergeKeys(s))),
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
    return Effect.flatMap(resolveMerge(this.state), (s) =>
      toFragment(compileMerge(s)(s.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.map(resolveMerge(this.state), (s) => ({
      conn: s.conn,
      compiled: compileMerge(s)(s.conn.dialect),
      decode: () => Effect.void,
      keys: mergeKeys(s),
      table: s.table,
      writes: Table.meta(s.table).sqlName,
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
