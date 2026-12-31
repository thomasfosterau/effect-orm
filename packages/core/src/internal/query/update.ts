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
import { type AnyExpr, type Expr, type Predicate, writeCondition } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import {
  renderSet,
  type ReturningSelection,
  type SqliteConflictAction,
  type SqliteOnlyWrite,
  sqliteOr,
} from "./insert.ts";
import {
  mutationKeys,
  mutationSources,
  type MutationState,
  qualifyReturning,
  renderMutationFrom,
} from "./mutation.ts";
import { andAll, type Plan, preview, quoteTable, renderFields, type SqlPreview } from "./plan.ts";
import {
  type Embedded,
  EmbedId,
  returningKeys,
  returningPlan,
  ReturningQuery,
} from "./returning.ts";
import type { SelectionResult, Unbound } from "./selection.ts";
import { mutationTarget, writeOf } from "./state.ts";

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
export const renderUpdate = (
  compiler: Compiler,
  mutationState: MutationState,
  returning?: Plan,
): string => {
  // With other tables in scope, column references are qualified.
  const qualify = (mutationState.from?.length ?? 0) > 0;
  let sql = `UPDATE${sqliteOr(compiler, "UPDATE OR ...", mutationState.or)} ${quoteTable(compiler, mutationState.table)} SET ${renderSet(compiler, mutationState.table, mutationState.set, qualify)}`;
  sql += renderMutationFrom(compiler, "FROM", mutationState);
  if (mutationState.where.length) sql += ` WHERE ${andAll(compiler, mutationState.where, qualify)}`;
  if (returning)
    sql += ` RETURNING ${renderFields(compiler, returning, qualifyReturning(compiler, qualify))}`;
  return sql;
};

export const compileUpdate =
  (mutationState: MutationState, returning?: Plan) =>
  (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect);
    return compiler.done(renderUpdate(compiler, mutationState, returning));
  };

export class UpdateQuery<
  T extends Table.AnyTable,
  S extends string = never,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<void, SqlError | EncodeError | ConstraintViolation, Unbound<B>> {
  constructor(private readonly state: MutationState) {
    super();
  }
  where(predicate: Predicate<Table.Scope<T> | S>): UpdateQuery<T, S, B> {
    return new UpdateQuery({
      ...this.state,
      where: [...this.state.where, writeCondition("update(...).where", predicate)],
    });
  }
  /** `UPDATE OR IGNORE`, `UPDATE OR REPLACE`... (SQLite): how a row that breaks a constraint is handled. */
  or(
    this: UpdateQuery<T, S, B> & SqliteOnlyWrite<T, "UPDATE OR ...">,
    action: SqliteConflictAction,
  ): UpdateQuery<T, S, B> {
    return new UpdateQuery({ ...this.state, or: action });
  }
  returning(): ReturningQuery<Table.Select<T>, Table.Dialects<T>, B>;
  returning<const S extends ReturningSelection<T>>(
    selection: S,
  ): ReturningQuery<SelectionResult<S, never>, Table.Dialects<T>, B>;
  returning(selection?: Record<string, AnyExpr>): ReturningQuery<any, any, any> {
    return new ReturningQuery(
      this.state.conn,
      this.state.table,
      mutationTarget("UPDATE", this.state.table),
      (plan) => (compiler) => renderUpdate(compiler, this.state, plan),
      returningPlan(this.state.table, selection),
      returningKeys(this.state.table, mutationKeys(this.state), selection),
      writeOf(this.state.table),
      mutationSources(this.state),
    );
  }
  /** @internal */
  [EmbedId](): Embedded {
    return {
      kind: "update",
      sql: (dialect) => inlineSql(compileUpdate(this.state)(dialect), dialect),
      fields: [],
      sources: mutationSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return executeRaw(
      this.state.conn,
      mutationTarget("UPDATE", this.state.table),
      compileUpdate(this.state),
      writeOf(this.state.table),
    ).pipe(
      classify(this.state.conn.dialect, [this.state.table]),
      Effect.andThen(invalidate(this.state.conn, mutationKeys(this.state))),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileUpdate(this.state)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return toFragment(compileUpdate(this.state)(this.state.conn.dialect));
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.succeed({
      conn: this.state.conn,
      compiled: compileUpdate(this.state)(this.state.conn.dialect),
      decode: () => Effect.void,
      keys: mutationKeys(this.state),
      table: this.state.table,
      writes: Table.meta(this.state.table).sqlName,
    });
  }
}

/**
 * What `update(table).set(...)` accepts after `.from(...)`: values, or
 * expressions over the updated table and the `from` tables (`S`).
 */
export type UpdateWith<T extends Table.AnyTable, S extends string> = {
  readonly [K in keyof Table.Update<T>]?:
    | Table.Update<T>[K]
    | Expr<NonNullable<Exclude<Table.Update<T>[K], AnyExpr>>, Table.Scope<T> | S>;
};

/** A table `.from(...)` / `.using(...)` adds: not one already in the statement. */
export type NewSource<F extends Table.AnyTable, T extends Table.AnyTable, S extends string> =
  Table.Name<F> extends Table.Name<T> | S
    ? { readonly "This table is already in the statement: use Table.alias": Table.Name<F> }
    : unknown;

/** Not runnable yet: choose rows with `.where(...)`, or `.all()`. */
export class UpdateSet<
  T extends Table.AnyTable,
  S extends string = never,
  B extends boolean = true,
> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
    private readonly values: UpdateWith<T, S>,
    private readonly from: ReadonlyArray<Table.AnyTable> = [],
  ) {}
  where(predicate: Predicate<Table.Scope<T> | S>): UpdateQuery<T, S, B> {
    return new UpdateQuery({
      conn: this.conn,
      table: this.table,
      set: this.values,
      where: [writeCondition("update(...).where", predicate)],
      from: this.from,
    });
  }
  /** Update every row in the table (once per row of the `from` tables, if any). */
  all(): UpdateQuery<T, S, B> {
    return new UpdateQuery({
      conn: this.conn,
      table: this.table,
      set: this.values,
      where: [],
      from: this.from,
    });
  }
}

export class UpdateBuilder<
  T extends Table.AnyTable,
  S extends string = never,
  B extends boolean = true,
> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
    private readonly from_: ReadonlyArray<Table.AnyTable> = [],
  ) {}
  /**
   * `UPDATE t SET ... FROM other WHERE ...`: read another table (or a
   * subquery `.as(name)`), joined by `.where(...)`. `set` and `where` may
   * use its columns. Postgres, and SQLite since 3.33.
   *
   *     db.update(posts)
   *       .from(users)
   *       .set({ authorName: users.name })
   *       .where(eq(posts.authorId, users.id))
   */
  from<F extends Table.AnyTable>(
    table: F & NewSource<F, T, S>,
  ): UpdateBuilder<T, S | Table.Scope<F>, B> {
    return new UpdateBuilder(this.conn, this.table, [...this.from_, table]);
  }
  set(values: UpdateWith<T, S>): UpdateSet<T, S, B> {
    return new UpdateSet(this.conn, this.table, values, this.from_);
  }
}
