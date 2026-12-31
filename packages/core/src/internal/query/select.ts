import * as Array from "effect/Array";
import { DeclarationError } from "../../DeclarationError.ts";
import { definedKeys } from "../defined.ts";
import * as Record from "effect/Record";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Option from "effect/Option";
import type * as Queue from "effect/Queue";
import type * as EffectScope from "effect/Scope";
import type * as Statement from "effect/sql/Statement";
import type * as Stream from "effect/Stream";
import {
  type BatchStep,
  BatchStepId,
  type Connection,
  type EncodeError,
  executeDecoded,
  invalidate,
  type Keys,
  type QueryError,
  ReadFromPrimary,
  toFragment,
} from "../../Connection.ts";
import type * as Database from "../../Database.ts";
import type * as DialectTypes from "../../Dialect.ts";
import { type Dialect, inlineSql } from "../../Dialect.ts";
import {
  type AnyExpr,
  type AnyCodec,
  clauseNode,
  type Expr,
  identifier,
  isExpr,
  type Node,
  type OrderTerm,
  type Predicate,
  raw,
  type Subquery,
  SubqueryTypeId,
  tablesOf,
  type WindowMarker,
} from "../../Expr.ts";
import type * as Json from "../../Json.ts";
import * as Table from "../../Table.ts";
import {
  type Operand,
  OperandId,
  type PostgresOnlyClause,
  setOperations,
  type SetOperations,
} from "./compound.ts";
import type { ReactiveOptions } from "./keys.ts";
import { isFlatSelection, type Plan, preview, type SqlPreview } from "./plan.ts";
import { type Embedded, embedFields, EmbedId, namedAliases } from "./returning.ts";
import {
  type FreeTables,
  GroupingSetId,
  type GroupingSetTables,
  type InScope,
  joinCondition,
  type JoinScope,
  type JoinUsing,
  type NaturalJoin,
  type QueryAllowed,
  type Requirements,
  type RowOf,
  type MaybeSelection,
  type TablesDialects,
  type TablesMap,
  type Unbound,
} from "./selection.ts";
import {
  compileSelect,
  cteWrites,
  effectiveSelection,
  InsertSourceId,
  type InsertSourceState,
  keysOf,
  type LockOptions,
  type LockStrength,
  planFlat,
  planSelect,
  selectAccess,
  type SelectState,
  selectTarget,
  sourcesOf,
  subqueryNode,
} from "./state.ts";
import { type StreamOptions, streamSelect } from "./stream.ts";

export type DuplicateTableError<N extends string> =
  `Table "${N}" is already in this query. Use Table.alias for self joins.`;
export type NotInDatabaseError<N extends string> =
  `Table "${N}" is not part of this query's database.`;
export type MissingSourceError<N extends string> =
  `This source reads table "${N}": join it before this source.`;
/** A table-valued source (e.g. `Json.elements`) reads tables that must already be in the query. */
export type SourceDeps<T, Src extends string> = T extends {
  readonly [Json.SourceDepsTypeId]: (_: never) => infer D extends string;
}
  ? [Exclude<D, Src>] extends [never]
    ? T
    : MissingSourceError<Exclude<D, Src>>
  : T;
export const LateralTypeId: unique symbol = Symbol.for("effect-orm/Lateral");
export type LateralTypeId = typeof LateralTypeId;

/**
 * A subquery in FROM / JOIN, under its alias. A correlated one reads `Deps`,
 * tables of the enclosing query, so it can only be joined with a LATERAL join
 * after them.
 */
export type Derived<
  A extends string,
  R,
  Deps extends string = never,
  D extends string = never,
> = Table.Table<A, Table.DerivedColumns<A, R>, never> & {
  readonly [LateralTypeId]: (_: never) => Deps;
  /** The dialects of the subquery's tables (see `Table.Dialects`). */
  readonly [Table.DialectTypeId]: (_: never) => D;
};

/** Options of `query.as(name, options)` that apply when it is a CTE (`db.with`). */
export interface CteOptions {
  /**
   * `AS MATERIALIZED` (true: compute it once) or `AS NOT MATERIALIZED`
   * (false: let the planner inline it). Both dialects; unset leaves it to
   * the planner.
   */
  readonly materialized?: boolean;
}

/** What `db.with` takes: an uncorrelated subquery source, `query.as(name)` or `Query.recursive`. */
export type CteSource = Table.AnyTable & { readonly [LateralTypeId]: (_: never) => never };

/** The first name among `Cs` that another of them has too. */
export type DuplicateCteName<Cs> = Cs extends readonly [
  infer H extends Table.AnyTable,
  ...infer R extends ReadonlyArray<Table.AnyTable>,
]
  ? Table.Name<H> extends Table.Name<R[number]>
    ? Table.Name<H>
    : DuplicateCteName<R>
  : never;

/** `Cs`, unless two of them have the same name: then those two fail with a message. */
export type UniqueCtes<Cs extends ReadonlyArray<CteSource>> = [DuplicateCteName<Cs>] extends [never]
  ? Cs
  : {
      readonly [K in keyof Cs]: Table.Name<Cs[K]> extends DuplicateCteName<Cs>
        ? `Two CTEs are named "${DuplicateCteName<Cs>}"`
        : Cs[K];
    };

/** The tables of the enclosing query a correlated subquery source reads. */
export type LateralDeps<T> = T extends {
  readonly [LateralTypeId]: (_: never) => infer D extends string;
}
  ? D
  : never;

export type NeedsLateralError =
  "This subquery is correlated: join it with innerJoinLateral, leftJoinLateral or crossJoinLateral.";

export type JoinTarget<T extends Table.AnyTable, Src extends string, DB extends string> = [
  LateralDeps<T>,
] extends [never]
  ? JoinTable<T, Src, DB>
  : NeedsLateralError;
export type JoinTable<T extends Table.AnyTable, Src extends string, DB extends string> =
  Table.SqlName<T> extends DB
    ? Table.Name<T> extends Src
      ? DuplicateTableError<Table.Name<T>>
      : SourceDeps<T, Src>
    : NotInDatabaseError<Table.SqlName<T>>;

/** A LATERAL join target: a subquery (or table-valued function) that may read the tables before it. */
export type LateralTarget<T extends Table.AnyTable, Src extends string> = [
  DialectTypes.PostgresOnly,
] extends [Src]
  ? LateralSubquery<T, Src>
  : "LATERAL joins are Postgres only";
export type LateralSubquery<T extends Table.AnyTable, Src extends string> = [
  Table.SqlName<T>,
] extends [never]
  ? Table.Name<T> extends Src
    ? DuplicateTableError<Table.Name<T>>
    : [Exclude<LateralDeps<T>, Src>] extends [never]
      ? SourceDeps<T, Src>
      : MissingSourceError<Exclude<LateralDeps<T>, Src>>
  : "A LATERAL join takes a subquery: query.as(alias).";

export type SelectSetOperations<
  Sel extends MaybeSelection,
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
  Outer extends string,
  Bound extends boolean,
> = SetOperations<
  RowOf<Sel, TM, Nullable, Joined>,
  FreeTables<Sel, InScope<TM>, Outer>,
  QueryAllowed<TM>,
  Bound
>;

export class SelectQuery<
  Sel extends MaybeSelection,
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
  DB extends string = string,
  Outer extends string = never,
  /** `false` for a query from `Query.unbound`, which has no database to run on. */
  Bound extends boolean = true,
>
  extends Effectable.Class<
    ReadonlyArray<RowOf<Sel, TM, Nullable, Joined>>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  >
  implements
    Subquery<RowOf<Sel, TM, Nullable, Joined>, FreeTables<Sel, InScope<TM>, Outer>>,
    SetOperations<
      RowOf<Sel, TM, Nullable, Joined>,
      FreeTables<Sel, InScope<TM>, Outer>,
      QueryAllowed<TM>,
      Bound
    >
{
  /** The dialect-only markers its clauses accept (a phantom: see `Dialect.Allowed`). */
  declare readonly _Allowed: (_: never) => QueryAllowed<TM>;
  /** Whether it is bound to a client (a phantom). */
  declare readonly _Bound: (_: never) => Bound;

  constructor(private readonly state: SelectState) {
    super();
  }

  private with(patch: Partial<SelectState>): any {
    return new SelectQuery({ ...this.state, ...patch });
  }

  private ops = setOperations(() => this[OperandId]());
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  union: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["union"] = this.ops
    .union as any;
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  unionAll: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["unionAll"] = this.ops
    .unionAll as any;
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  intersect: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["intersect"] = this.ops
    .intersect as any;
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  intersectAll: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["intersectAll"] = this
    .ops.intersectAll as any;
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  except: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["except"] = this.ops
    .except as any;
  // SAFETY: the set operations combine this select's state; `SelectSetOperations` types them by its
  // selection.
  exceptAll: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["exceptAll"] = this.ops
    .exceptAll as any;

  /**
   * Make this a correlated subquery: its clauses may refer to `tables`, which
   * belong to the enclosing query. Until it is used inside a query that has
   * them, it cannot be run (it requires `TableNotInQuery<...>`).
   *
   *     db.select().from(posts).where(exists(
   *       db.select().from(comments).correlate(posts).where(eq(comments.postId, posts.id))))
   */
  correlate<const Ts extends ReadonlyArray<Table.AnyTable>>(
    ..._tables: Ts
  ): SelectQuery<Sel, TM, Nullable, Joined, DB, Outer | Table.Name<Ts[number]>, Bound> {
    return this;
  }

  /** Rows the condition is true for. `undefined` leaves the query as it is, for an optional filter. */
  where(
    predicate?: Predicate<InScope<TM> | Outer>,
  ): SelectQuery<Sel, TM, Nullable, Joined, DB, Outer, Bound> {
    if (predicate === undefined) return this;
    return this.with({ where: [...this.state.where, clauseNode("where", predicate)] });
  }

  innerJoin<T extends Table.AnyTable>(
    table: T & JoinTarget<T, InScope<TM>, DB>,
    on:
      | Predicate<JoinScope<TM, T> | Outer>
      | JoinUsing<keyof Table.Columns<T> & string>
      | NaturalJoin,
  ): SelectQuery<Sel, TM & { readonly [K in Table.Name<T>]: T }, Nullable, true, DB, Outer, Bound> {
    return this.with({
      joins: [...this.state.joins, { kind: "INNER", lateral: false, table, ...joinCondition(on) }],
    });
  }

  /**
   * `CROSS JOIN`: every combination of rows. Mostly for table-valued sources
   * that read the rows already joined, e.g. `crossJoin(Json.elements(posts.tags, "tag"))`.
   */
  crossJoin<T extends Table.AnyTable>(
    table: T & JoinTarget<T, InScope<TM>, DB>,
  ): SelectQuery<Sel, TM & { readonly [K in Table.Name<T>]: T }, Nullable, true, DB, Outer, Bound> {
    return this.with({
      joins: [...this.state.joins, { kind: "CROSS", lateral: false, table, on: Option.none() }],
    });
  }

  /** The joined table's columns become nullable in the result. */
  leftJoin<T extends Table.AnyTable>(
    table: T & JoinTarget<T, InScope<TM>, DB>,
    on:
      | Predicate<JoinScope<TM, T> | Outer>
      | JoinUsing<keyof Table.Columns<T> & string>
      | NaturalJoin,
  ): SelectQuery<
    Sel,
    TM & { readonly [K in Table.Name<T>]: T },
    Nullable | Table.Name<T>,
    true,
    DB,
    Outer,
    Bound
  > {
    return this.with({
      joins: [...this.state.joins, { kind: "LEFT", lateral: false, table, ...joinCondition(on) }],
    });
  }

  /**
   * `RIGHT JOIN`: every row of `table`, so the columns of the tables joined
   * before it become nullable in the result.
   */
  rightJoin<T extends Table.AnyTable>(
    table: T & JoinTarget<T, InScope<TM>, DB>,
    on:
      | Predicate<JoinScope<TM, T> | Outer>
      | JoinUsing<keyof Table.Columns<T> & string>
      | NaturalJoin,
  ): SelectQuery<
    Sel,
    TM & { readonly [K in Table.Name<T>]: T },
    Nullable | (keyof TM & string),
    true,
    DB,
    Outer,
    Bound
  > {
    return this.with({
      joins: [...this.state.joins, { kind: "RIGHT", lateral: false, table, ...joinCondition(on) }],
    });
  }

  /**
   * `FULL JOIN`: every row of both sides, so every table's columns become
   * nullable. Postgres needs an equality (merge- or hash-joinable) condition.
   */
  fullJoin<T extends Table.AnyTable>(
    table: T & JoinTarget<T, InScope<TM>, DB>,
    on:
      | Predicate<JoinScope<TM, T> | Outer>
      | JoinUsing<keyof Table.Columns<T> & string>
      | NaturalJoin,
  ): SelectQuery<
    Sel,
    TM & { readonly [K in Table.Name<T>]: T },
    Nullable | (keyof TM & string) | Table.Name<T>,
    true,
    DB,
    Outer,
    Bound
  > {
    return this.with({
      joins: [...this.state.joins, { kind: "FULL", lateral: false, table, ...joinCondition(on) }],
    });
  }

  /**
   * `INNER JOIN LATERAL`: the subquery may read the tables already in the
   * query (`correlate` them). Postgres only.
   *
   *     const recent = db.select({ id: comments.id, body: comments.body }).from(comments)
   *       .correlate(posts).where(eq(comments.postId, posts.id))
   *       .orderBy(desc(comments.id)).limit(3).as("recent")
   *     db.select({ title: posts.title, body: recent.body }).from(posts).crossJoinLateral(recent)
   */
  innerJoinLateral<T extends Table.AnyTable>(
    table: T & LateralTarget<T, InScope<TM>>,
    on: Predicate<JoinScope<TM, T> | Outer>,
  ): SelectQuery<Sel, TM & { readonly [K in Table.Name<T>]: T }, Nullable, true, DB, Outer, Bound> {
    return this.with({
      joins: [
        ...this.state.joins,
        { kind: "INNER", lateral: true, table, on: Option.some(clauseNode("on", on)) },
      ],
    });
  }

  /** `LEFT JOIN LATERAL`: as `innerJoinLateral`, keeping rows without a match (nullable columns). */
  leftJoinLateral<T extends Table.AnyTable>(
    table: T & LateralTarget<T, InScope<TM>>,
    on: Predicate<JoinScope<TM, T> | Outer>,
  ): SelectQuery<
    Sel,
    TM & { readonly [K in Table.Name<T>]: T },
    Nullable | Table.Name<T>,
    true,
    DB,
    Outer,
    Bound
  > {
    return this.with({
      joins: [
        ...this.state.joins,
        { kind: "LEFT", lateral: true, table, on: Option.some(clauseNode("on", on)) },
      ],
    });
  }

  /** `CROSS JOIN LATERAL`: every row of the subquery, run for each row before it. */
  crossJoinLateral<T extends Table.AnyTable>(
    table: T & LateralTarget<T, InScope<TM>>,
  ): SelectQuery<Sel, TM & { readonly [K in Table.Name<T>]: T }, Nullable, true, DB, Outer, Bound> {
    return this.with({
      joins: [...this.state.joins, { kind: "CROSS", lateral: true, table, on: Option.none() }],
    });
  }

  orderBy(
    ...terms: ReadonlyArray<
      | OrderTerm<InScope<TM> | Outer | WindowMarker>
      | Expr<unknown, InScope<TM> | Outer | WindowMarker>
    >
  ): this {
    const order = terms.map((term) =>
      isExpr(term)
        ? { node: term.node, direction: "ASC" as const }
        : {
            node: clauseNode("orderBy", term.expr),
            direction: term.direction,
            ...definedKeys({ nulls: term.nulls }),
          },
    );
    return this.with({ orderBy: [...this.state.orderBy, ...order] });
  }

  /**
   * `GROUP BY`. A grouping set (Postgres's `rollup`, `cube`, `groupingSets`)
   * makes its tables' columns nullable in the result: its subtotal rows hold
   * NULL for the columns they don't group by.
   */
  groupBy<const Es extends ReadonlyArray<Expr<unknown, InScope<TM> | Outer>>>(
    ...exprs: Es
  ): SelectQuery<Sel, TM, Nullable | GroupingSetTables<Es[number]>, Joined, DB, Outer, Bound> {
    const sets = exprs.filter((expr) => GroupingSetId in expr);
    return this.with({
      groupBy: [...this.state.groupBy, ...exprs.map((expr) => clauseNode("groupBy", expr))],
      ...definedKeys({
        groupingNullable: sets.length
          ? [
              ...(this.state.groupingNullable ?? []),
              ...sets.flatMap((set) => [...tablesOf(set.node)]),
            ]
          : undefined,
      }),
    });
  }

  having(predicate: Predicate<InScope<TM> | Outer>): this {
    return this.with({ having: [...this.state.having, clauseNode("having", predicate)] });
  }

  limit(count: number): this {
    return this.with({ limit: Option.some(count) });
  }

  offset(count: number): this {
    return this.with({ offset: Option.some(count) });
  }

  /**
   * Read from the primary, even with read replicas. Reads already go to the
   * primary inside a transaction and once the request wrote a table they read.
   */
  primary(): this {
    // SAFETY: `with` keeps the builder's class and type parameters, changing only the routing.
    return this.with({ primary: true }) as this;
  }

  /**
   * Lock the rows read until the transaction ends (`FOR UPDATE`, ...).
   * Postgres only. A locking read always runs on the primary.
   *
   *     db.select().from(jobs).where(isNull(jobs.doneAt)).limit(10)
   *       .for("update", { skipLocked: true })
   */
  for(
    strength: LockStrength,
    options: LockOptions<TM[keyof TM]> = {},
  ): SelectQuery<
    Sel,
    TM,
    Nullable,
    Joined,
    DB,
    Outer | PostgresOnlyClause<QueryAllowed<TM>>,
    Bound
  > {
    if (options.noWait && options.skipLocked)
      throw new DeclarationError({ message: "A row lock takes noWait or skipLocked, not both" });
    const of: ReadonlyArray<Table.AnyTable> =
      options.of === undefined
        ? []
        : globalThis.Array.isArray(options.of)
          ? options.of
          : [options.of];
    return this.with({
      lock: Option.some({
        strength,
        of: of.map((anyTable) => Table.meta(anyTable).name),
        wait: options.noWait ? " NOWAIT" : options.skipLocked ? " SKIP LOCKED" : "",
      }),
    });
  }

  /**
   * This query as a source for FROM or a join, under `alias`: its fields
   * become the columns of `alias`. The selection must be flat.
   *
   *     const latest = db.select({ id: versions.docId, v: max(versions.version) })
   *       .from(versions).groupBy(versions.docId).as("latest")
   *     db.select({ title: docs.title, v: latest.v })
   *       .from(docs).innerJoin(latest, eq(latest.id, docs.id))
   */
  as<const A extends string>(
    alias: A,
    options?: CteOptions,
  ): Derived<
    A,
    RowOf<Sel, TM, Nullable, Joined>,
    FreeTables<Sel, InScope<TM>, Outer>,
    TablesDialects<TM>
  > {
    const plan = planFlat(this.state, "A subquery in FROM");
    const table = derivedTable(this.state, plan, alias, options);
    // SAFETY: the table is built from this select's flat selection, named `A`, as the signature
    // states.
    return table as any;
  }

  /** @internal */
  [EmbedId](): Embedded {
    const plan = planSelect(this.state, namedAliases);
    return {
      kind: "select",
      sql: (dialect) => inlineSql(compileSelect(this.state, plan)(dialect), dialect),
      fields: embedFields(plan),
      sources: sourcesOf(this.state),
    };
  }

  /** @internal */
  [OperandId](): Operand {
    return { _tag: "Select", state: this.state };
  }

  /** @internal What `insert(...).select(query)` inserts. */
  [InsertSourceId](): InsertSourceState {
    return { state: this.state };
  }

  /** @internal What `exists`, `inArray` and `scalar` render. */
  get [SubqueryTypeId](): Subquery<
    RowOf<Sel, TM, Nullable, Joined>,
    FreeTables<Sel, InScope<TM>, Outer>
  >[SubqueryTypeId] {
    const plan = planSelect(this.state);
    const flat = isFlatSelection(effectiveSelection(this.state));
    // SAFETY: the subquery's node and columns come from this select's plan, which decodes its row
    // type.
    return {
      node: subqueryNode(this.state, plan),
      // A whole table is several columns, whatever its key count.
      columns: flat ? Record.values(plan.fieldSchemas) : [],
    } as any;
  }

  /** The first row, if any. */
  first(): Effect.Effect<
    Option.Option<RowOf<Sel, TM, Nullable, Joined>>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    // SAFETY: the rows decode to the row type, so their head is an `Option` of it; the requirements
    // are type-level.
    return Effect.map(this.limit(1).asEffect(), Array.head) as any;
  }

  /**
   * Exactly the first row, failing with `Cause.NoSuchElementError` when there
   * is none, like `SqlSchema.findOne`, so `Effect.catchNoSuchElement` and
   * `Effect.catchTag("NoSuchElementError", ...)` handle it. The message names
   * the SQL that found nothing.
   */
  one(): Effect.Effect<
    RowOf<Sel, TM, Nullable, Joined>,
    QueryError | Cause.NoSuchElementError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    const limitSelectQuery = this.limit(1);
    // SAFETY: the rows decode to the row type; the requirements are type-level.
    return Effect.flatMap(limitSelectQuery.asEffect(), (rows) =>
      Array.isReadonlyArrayNonEmpty(rows)
        ? Effect.succeed(rows[0])
        : Effect.fail(
            new Cause.NoSuchElementError(`No row returned by: ${limitSelectQuery.toSQL().sql}`),
          ),
    ) as any;
  }

  asEffect(): Effect.Effect<
    ReadonlyArray<RowOf<Sel, TM, Nullable, Joined>>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    const plan = planSelect(this.state);
    const writes = cteWrites(this.state);
    const run = executeDecoded(
      this.state.conn,
      selectTarget(this.state),
      compileSelect(this.state, plan),
      plan.prepare,
      plan.schema,
      selectAccess(this.state),
    );
    // SAFETY: the plan's schema decodes the row type; the requirements are type-level.
    return (
      writes.length ? Effect.tap(run, () => invalidate(this.state.conn, writes)) : run
    ) as any;
  }

  /**
   * The rows as a `Stream`, decoded one by one, for result sets too large to
   * hold in memory.
   *
   *     yield* db.select().from(events).where(gt(events.at, since))
   *       .stream()
   *       .pipe(Stream.runForEach(publish))
   *
   * On Postgres it runs one statement through the driver's `Statement.stream`
   * (`@effect/sql-pg` reads it with a cursor). The SQLite drivers of
   * `effect/sql` cannot stream, so there it reads pages of `pageSize` rows
   * (default 1000), each a separate statement seeking past the last row read
   * by the ordering keys (keyset pagination). That needs a query over one
   * table with a primary key, no `groupBy`, `having` or `distinct`, ordered
   * (if at all) by non-null columns of that table; the primary key is added
   * to the ordering to make it total. Other queries are read whole and then
   * streamed. Pages are separate statements, so outside a transaction they
   * can see writes made while the stream runs.
   */
  stream(
    options: StreamOptions = {},
  ): Stream.Stream<
    RowOf<Sel, TM, Nullable, Joined>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    // SAFETY: the stream decodes rows with this select's plan; the requirements are type-level.
    return streamSelect(this.state, options) as any;
  }

  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileSelect(this.state, planSelect(this.state))(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<
    Statement.Fragment,
    EncodeError,
    Requirements<Sel, InScope<TM>> | Unbound<Bound>
  > {
    return toFragment(
      compileSelect(this.state, planSelect(this.state, namedAliases))(this.state.conn.dialect),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<ReadonlyArray<RowOf<Sel, TM, Nullable, Joined>>>> {
    const plan = planSelect(this.state);
    return Effect.succeed({
      conn: this.state.conn,
      compiled: compileSelect(this.state, plan)(this.state.conn.dialect),
      // SAFETY: the plan's decoder decodes the row type.
      decode: plan.decode as any,
    });
  }

  /**
   * The rows now, then again each time a table the query reads is written
   * through this client: by a builder `insert` / `update` / `deleteFrom`, or
   * `Reactivity.invalidate` on the client's `Reactivity`. Writes inside a
   * transaction re-run it once the transaction commits, and never if it
   * rolls back. Re-runs read from the primary, so they see the write that
   * triggered them even with lagging replicas.
   */
  reactive(
    options?: ReactiveOptions,
  ): Stream.Stream<
    ReadonlyArray<RowOf<Sel, TM, Nullable, Joined>>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    // SAFETY: the reactive query reruns this select, so it yields its rows; the requirements are
    // type-level.
    return this.state.conn.reactivity.stream(this.reactiveKeys(options), this.fromPrimary()) as any;
  }

  /** Like `.reactive()`, as a queue of results that lives as long as the scope. */
  reactiveMailbox(
    options?: ReactiveOptions,
  ): Effect.Effect<
    Queue.Dequeue<ReadonlyArray<RowOf<Sel, TM, Nullable, Joined>>, QueryError>,
    never,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound> | EffectScope.Scope
  > {
    // SAFETY: the reactive query reruns this select, so it yields its rows; the requirements are
    // type-level.
    return this.state.conn.reactivity.query(this.reactiveKeys(options), this.fromPrimary()) as any;
  }

  private reactiveKeys(options?: ReactiveOptions): Keys {
    return options?.keys ?? keysOf(this.state);
  }

  private fromPrimary(): Effect.Effect<unknown, QueryError, unknown> {
    return Effect.provideService(this.asEffect(), ReadFromPrimary, true);
  }

  /** @internal What `View.make` needs: the SQL with inlined values, and the column schemas. */
  viewDefinition(nameOf: (key: string, field: Option.Option<AnyExpr>) => string): ViewDefinition {
    const plan = planFlat(this.state, "A view", nameOf);
    return {
      names: columnNames(plan),
      inline: (alias, options) => derivedTable(this.state, plan, alias, options),
      sql: (dialect) => compileSelect(this.state, plan, true)(dialect).sql,
      columns: plan.fieldSchemas,
      sources: sourcesOf(this.state),
      keys: keysOf(this.state),
    };
  }
}

/**
 * Any select query, for helpers that work on queries generically. Clauses
 * that keep the query's shape (`where`, `orderBy`, `groupBy`, `having`,
 * `limit`, `offset`) return the same type, so a helper keeps its caller's
 * row type:
 *
 *     const page = <Q extends Query.AnySelect>(query: Q, n: number, size: number): Q =>
 *       query.limit(size).offset(n * size)
 */
export type AnySelect = SelectQuery<any, any, any, any, any, any, any>;

/** The row type of a select query (or any query that returns rows). */
export type Row<Q> = Q extends { asEffect(): Effect.Effect<ReadonlyArray<infer R>, any, any> }
  ? R
  : never;

/** The table names a select query reads. */
export type Sources<Q> =
  Q extends SelectQuery<any, infer TM, any, any, any, any, any> ? keyof TM & string : never;

/**
 * What a select query's `where` and `orderBy` accept: its table names, and
 * the markers of its dialect's own syntax (see `Dialect.Allowed`).
 */
export type Scope<Q> =
  Q extends SelectQuery<any, infer TM, any, any, any, any, any> ? InScope<TM> : never;

/** The SQL name of each column of a flat plan, by its key. */
const columnNames = (plan: Plan): globalThis.Record<string, string> =>
  Record.fromEntries(
    Array.zipWith(Record.keys(plan.fieldSchemas), plan.fields, (key, field) => [key, field.alias]),
  );

/** A query as a source in FROM, or a CTE, under `alias`. */
const derivedTable = (
  state: SelectState,
  plan: Plan,
  alias: string,
  options?: CteOptions,
): Table.AnyTable => {
  const body = subqueryNode(state, plan);
  return Table.unsafeMakeDerived(alias, plan.fieldSchemas, {
    sqlName: "",
    source: raw("(", body, ") AS ", identifier(alias)),
    cte: { body, recursive: false, ...definedKeys({ materialized: options?.materialized }) },
    reads: sourcesOf(state),
    names: columnNames(plan),
  });
};

export interface ViewDefinition {
  /** The SQL name of each column, by its key. */
  readonly names: globalThis.Record<string, string>;
  /** The view's query as a subquery source. */
  readonly inline: (alias: string, options?: CteOptions) => Table.AnyTable;
  readonly sql: (dialect: Dialect) => string;
  readonly columns: globalThis.Record<string, AnyCodec>;
  /** SQL names of the tables (and views) the query reads. */
  readonly sources: ReadonlyArray<string>;
  /** The tables whose writes change the view's rows (through views it reads, too). */
  readonly keys: ReadonlyArray<string>;
}

/** A source to select from: a table or a view, which belongs to one of the client's databases. */
export type FromTarget<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [
  LateralDeps<T>,
] extends [never]
  ? FromTable<T, Dbs>
  : "A correlated subquery cannot be selected from: join it laterally.";
export type FromTable<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [Dbs] extends [
  never,
]
  ? unknown
  : [Table.SqlName<T>] extends [never]
    ? unknown
    : Database.Routable<T, Dbs>;
/** The tables a query may join: those of the database that declares its FROM table. */
/** Builders over no database (`Query.unbound`, view definitions) build unbound queries. */
export type IsBound<Dbs> = [Dbs] extends [never] ? false : true;

export type QueryTables<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [
  Dbs,
] extends [never]
  ? string
  : [Table.SqlName<T>] extends [never]
    ? string
    : Database.TableNames<Database.Owning<T, Dbs>>;

export class SelectBuilder<
  Sel extends MaybeSelection,
  Dbs extends Database.AnyDatabase = Database.AnyDatabase,
  /** Tables the DISTINCT ON expressions read: the query must have them. */
  On extends string = never,
> {
  constructor(
    private readonly route: (table: Table.AnyTable) => Connection,
    private readonly selection: Sel,
    private readonly distinct: boolean | ReadonlyArray<Node>,
    private readonly ctes: ReadonlyArray<Table.AnyTable> = [],
  ) {}

  /**
   * The query runs on the database that declares `table`, or for a subquery
   * (`query.as(alias)`) on that query's; joins must stay in that database.
   */
  from<T extends Table.AnyTable>(
    table: T & FromTarget<T, Dbs>,
  ): SelectQuery<
    Sel,
    { readonly [K in Table.Name<T>]: T },
    never,
    false,
    QueryTables<T, Dbs>,
    On,
    IsBound<Dbs>
  > {
    return new SelectQuery({
      conn: this.route(table),
      selection: Option.fromUndefinedOr(this.selection),
      from: table,
      joins: [],
      where: [],
      groupBy: [],
      having: [],
      orderBy: [],
      limit: Option.none(),
      offset: Option.none(),
      distinct: this.distinct,
      primary: false,
      lock: Option.none(),
      ctes: this.ctes,
    });
  }
}
