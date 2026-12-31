import * as Effect from "effect/Effect";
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
  toFragment,
} from "../../Connection.ts";
import { classify, type ConstraintViolation } from "../../DatabaseError.ts";
import { type Compiled, Compiler, type Dialect, inlineSql } from "../../Dialect.ts";
import { type AnyExpr, type Predicate, writeCondition } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import type { ReturningSelection } from "./insert.ts";
import {
  mutationKeys,
  mutationSources,
  type MutationState,
  qualifyReturning,
  renderMutationFrom,
} from "./mutation.ts";
import {
  andAll,
  type Plan,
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
} from "./returning.ts";
import type { SelectionResult, Unbound } from "./selection.ts";
import { mutationTarget, writeOf } from "./state.ts";
import type { NewSource } from "./update.ts";

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
export const renderDelete = (
  compiler: Compiler,
  mutationState: MutationState,
  returning?: Plan,
): string => {
  if (mutationState.from?.length) postgresOnly(compiler, "DELETE ... USING statements");
  const qualify = (mutationState.from?.length ?? 0) > 0;
  let sql = `DELETE FROM ${quoteTable(compiler, mutationState.table)}`;
  sql += renderMutationFrom(compiler, "USING", mutationState);
  if (mutationState.where.length) sql += ` WHERE ${andAll(compiler, mutationState.where, qualify)}`;
  if (returning)
    sql += ` RETURNING ${renderFields(compiler, returning, qualifyReturning(compiler, qualify))}`;
  return sql;
};

export const compileDelete =
  (mutationState: MutationState, returning?: Plan) =>
  (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect);
    return compiler.done(renderDelete(compiler, mutationState, returning));
  };

export class DeleteQuery<
  T extends Table.AnyTable,
  S extends string = never,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<void, SqlError | EncodeError | ConstraintViolation, Unbound<B>> {
  constructor(private readonly state: MutationState) {
    super();
  }
  where(predicate: Predicate<Table.Scope<T> | S>): DeleteQuery<T, S, B> {
    return new DeleteQuery({
      ...this.state,
      where: [...this.state.where, writeCondition("deleteFrom(...).where", predicate)],
    });
  }
  returning(): ReturningQuery<Table.Select<T>, Table.Dialects<T>, B>;
  returning<const S extends ReturningSelection<T>>(
    selection: S,
  ): ReturningQuery<SelectionResult<S, never>, Table.Dialects<T>, B>;
  returning(selection?: Record<string, AnyExpr>): ReturningQuery<any, any, any> {
    return new ReturningQuery(
      this.state.conn,
      this.state.table,
      mutationTarget("DELETE", this.state.table),
      (plan) => (compiler) => renderDelete(compiler, this.state, plan),
      returningPlan(this.state.table, selection),
      returningKeys(this.state.table, mutationKeys(this.state), selection),
      writeOf(this.state.table),
      mutationSources(this.state),
    );
  }
  /** @internal */
  [EmbedId](): Embedded {
    return {
      kind: "delete",
      sql: (dialect) => inlineSql(compileDelete(this.state)(dialect), dialect),
      fields: [],
      sources: mutationSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return executeRaw(
      this.state.conn,
      mutationTarget("DELETE", this.state.table),
      compileDelete(this.state),
      writeOf(this.state.table),
    ).pipe(
      classify(this.state.conn.dialect, [this.state.table]),
      Effect.andThen(invalidate(this.state.conn, mutationKeys(this.state))),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileDelete(this.state)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return toFragment(compileDelete(this.state)(this.state.conn.dialect));
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.succeed({
      conn: this.state.conn,
      compiled: compileDelete(this.state)(this.state.conn.dialect),
      decode: () => Effect.void,
      keys: mutationKeys(this.state),
      table: this.state.table,
      writes: Table.meta(this.state.table).sqlName,
    });
  }
}

/** `.using(...)` is Postgres syntax: no SQLite table may be in the statement. */
export type PostgresUsing<F extends Table.AnyTable, T extends Table.AnyTable> = "postgres" extends
  | Table.Dialects<T>
  | Table.Dialects<F>
  ? "sqlite" extends Table.Dialects<T> | Table.Dialects<F>
    ? { readonly "DELETE ... USING is Postgres only": never }
    : unknown
  : { readonly "DELETE ... USING is Postgres only": never };

/** Not runnable yet: choose rows with `.where(...)`, or `.all()`. */
export class DeleteBuilder<
  T extends Table.AnyTable,
  S extends string = never,
  B extends boolean = true,
> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
    private readonly using_: ReadonlyArray<Table.AnyTable> = [],
  ) {}
  /**
   * `DELETE FROM t USING other WHERE ...` (Postgres): delete the rows that
   * match rows of another table, joined by `.where(...)`. On SQLite, use
   * `.where(exists(...))` or `inArray` with a subquery.
   */
  using<F extends Table.AnyTable>(
    table: F & NewSource<F, T, S> & PostgresUsing<F, T>,
  ): DeleteBuilder<T, S | Table.Scope<F>, B> {
    return new DeleteBuilder(this.conn, this.table, [...this.using_, table]);
  }
  where(predicate: Predicate<Table.Scope<T> | S>): DeleteQuery<T, S, B> {
    return new DeleteQuery({
      conn: this.conn,
      table: this.table,
      set: {},
      where: [writeCondition("deleteFrom(...).where", predicate)],
      from: this.using_,
    });
  }
  /** Delete every row in the table (that matches a row of the `using` tables, if any). */
  all(): DeleteQuery<T, S, B> {
    return new DeleteQuery({
      conn: this.conn,
      table: this.table,
      set: {},
      where: [],
      from: this.using_,
    });
  }
}
