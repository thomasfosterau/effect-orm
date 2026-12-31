import type * as Effect from "effect/Effect";
import { definedKeys } from "../defined.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Order from "effect/Order";
import * as Effectable from "effect/Effectable";
import * as Schema from "effect/Schema";
import { type Connection, executeDecoded, type QueryError, read } from "../../Connection.ts";
import type * as DialectTypes from "../../Dialect.ts";
import { Compiler, type Dialect, inlineSql } from "../../Dialect.ts";
import { identifier, raw, type Subquery, type SubqueryNode, SubqueryTypeId } from "../../Expr.ts";
import * as Table from "../../Table.ts";
import {
  isFlatSelection,
  type Plan,
  planSelection,
  postgresOnly,
  preview,
  type SqlPreview,
} from "./plan.ts";
import { type Embedded, EmbedId } from "./returning.ts";
import type { CteOptions, Derived, SelectQuery } from "./select.ts";
import type { Selection, TableNotInQuery, TablesDialects, Unbound } from "./selection.ts";
import {
  isLimited,
  keysOf,
  outerJoined,
  renderLimit,
  renderSelect,
  type SelectState,
  sourcesOf,
} from "./state.ts";
import * as Option from "effect/Option";

export type SetOperator =
  | "UNION"
  | "UNION ALL"
  | "INTERSECT"
  | "INTERSECT ALL"
  | "EXCEPT"
  | "EXCEPT ALL";

export const OperandId: unique symbol = Symbol.for("effect-orm/Query/Operand");
export type OperandId = typeof OperandId;

/**
 * A query that can stand in a set operation: a select or a compound query.
 * Naming only what a set operation reads keeps checking an operand cheap,
 * where comparing it with a whole `SelectQuery` instantiates every method.
 */
export interface AnySetOperand extends Subquery<any, any> {
  /** @internal */
  [OperandId](): Operand;
}

export type OperandRow<Q> = Q extends Subquery<infer R, any> ? R : never;
/** The dialects of a select's tables (see `Table.Dialects`); a compound query's are not tracked. */
export type OperandDialects<Q> =
  Q extends SelectQuery<any, infer TM, any, any, any, any, any> ? TablesDialects<TM> : never;
export type OperandOuter<Q> = Q extends Subquery<any, infer O> ? O : never;
/** Whether a set operand is bound to a client: a compound is bound only if all its operands are. */
export type OperandBound<Q> = Q extends { readonly _Bound: (_: never) => infer B extends boolean }
  ? B
  : true;
export type BothBound<B extends boolean, Q> = B extends true ? OperandBound<Q> : false;

/** Fails to type check unless `Other` has the same fields as `Row`, each assignable to `Row`'s. */
export type MatchingFields<Row, Other> = [keyof Row] extends [keyof Other]
  ? [keyof Other] extends [keyof Row]
    ? [Other] extends [Row]
      ? unknown
      : "Both queries must select the same fields: a field's type differs"
    : "Both queries must select the same fields"
  : "Both queries must select the same fields";

export type Operand =
  | { readonly _tag: "Select"; readonly state: SelectState }
  | { readonly _tag: "Compound"; readonly state: CompoundState };

export interface CompoundState {
  readonly conn: Connection;
  /** The output columns, in order: the first query's fields. */
  readonly keys: ReadonlyArray<string>;
  readonly plan: Plan;
  readonly first: Operand;
  readonly parts: ReadonlyArray<{ readonly op: SetOperator; readonly operand: Operand }>;
  readonly orderBy: ReadonlyArray<{ readonly key: string; readonly direction: "ASC" | "DESC" }>;
  readonly limit: Option.Option<number>;
  readonly offset: Option.Option<number>;
}

/** A select's flat selection, planned with its fields in `keys` order (SQL matches columns by position). */
export const planOrdered = (selectState: SelectState, keys: ReadonlyArray<string>): Plan => {
  const selection = Option.getOrUndefined(Option.filter(selectState.selection, isFlatSelection));
  if (selection === undefined) {
    throw new DeclarationError({
      message: "A set operation needs flat selections: select({ a: t.a, ... })",
    });
  }
  const own = Record.keys(selection);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) {
    throw new DeclarationError({
      message: `A set operation's queries must select the same fields: ${keys.join(", ")} / ${own.join(", ")}`,
    });
  }
  const ordered: Selection = Record.fromEntries(
    Array.sort(
      Record.toEntries(selection),
      Order.mapInput(Order.Number, ([key]: readonly [string, unknown]) => keys.indexOf(key)),
    ),
  );
  return planSelection(ordered, outerJoined(selectState), (path) => path.join("."));
};

export const operandKeys = (operand: Operand): ReadonlyArray<string> =>
  Predicate.isTagged(operand, "Compound")
    ? operand.state.keys
    : Option.match(operand.state.selection, { onNone: () => [], onSome: Record.keys });

export const renderOperand = (
  compiler: Compiler,
  operand: Operand,
  keys: ReadonlyArray<string>,
  index: number,
): string => {
  const columns = () => keys.map((key) => compiler.quote(key)).join(", ");
  if (Predicate.isTagged(operand, "Compound"))
    return `SELECT ${columns()} FROM (${renderCompound(compiler, operand.state)}) AS ${compiler.quote(`_s${index}`)}`;
  const state = operand.state;
  const sql = renderSelect(compiler, state, planOrdered(state, keys));
  // Neither dialect lets ORDER BY / LIMIT inside an operand without a subquery (SQLite at all).
  return state.orderBy.length || isLimited(state) || Option.isSome(state.lock)
    ? `SELECT ${columns()} FROM (${sql}) AS ${compiler.quote(`_s${index}`)}`
    : sql;
};

export const renderCompound = (compiler: Compiler, compoundState: CompoundState): string => {
  let sql = renderOperand(compiler, compoundState.first, compoundState.keys, 0);
  compoundState.parts.forEach((part, index) => {
    if (part.op.endsWith(" ALL") && part.op !== "UNION ALL")
      postgresOnly(compiler, `${part.op} operations`);
    sql += ` ${part.op} ${renderOperand(compiler, part.operand, compoundState.keys, index + 1)}`;
  });
  if (compoundState.orderBy.length)
    sql += ` ORDER BY ${compoundState.orderBy.map((options) => `${compiler.quote(options.key)} ${options.direction}`).join(", ")}`;
  sql += renderLimit(compiler, compoundState.limit, compoundState.offset);
  return sql;
};

export const operandSources = (operand: Operand): ReadonlyArray<string> =>
  Predicate.isTagged(operand, "Select") ? sourcesOf(operand.state) : compoundSources(operand.state);

export const compoundSources = (compoundState: CompoundState): ReadonlyArray<string> =>
  Array.dedupe(
    [compoundState.first, ...compoundState.parts.map((part) => part.operand)].flatMap(
      operandSources,
    ),
  );

/** The tables a compound query reads, views resolved, for read-your-writes. */
export const compoundKeys = (compoundState: CompoundState): ReadonlyArray<string> =>
  Array.dedupe(
    [compoundState.first, ...compoundState.parts.map((part) => part.operand)].flatMap((operand) =>
      Predicate.isTagged(operand, "Select") ? keysOf(operand.state) : compoundKeys(operand.state),
    ),
  );

export const compoundNode = (compoundState: CompoundState): SubqueryNode => ({
  _tag: "Subquery",
  render: (compiler) => renderCompound(compiler, compoundState),
  sources: compoundSources(compoundState),
});

export const compoundStart = (first: Operand, conn: Connection): CompoundState => {
  const keys = operandKeys(first);
  return {
    conn,
    keys,
    plan: Predicate.isTagged(first, "Compound") ? first.state.plan : planOrdered(first.state, keys),
    first,
    parts: [],
    orderBy: [],
    limit: Option.none(),
    offset: Option.none(),
  };
};

/** Combine `left` with `right`, left-associatively whatever the operators' SQL precedence. */
export const combine = (
  left: Operand,
  op: SetOperator,
  right: AnySetOperand,
): CompoundQuery<any, any, any, any> => {
  const conn = left.state.conn;
  let base: CompoundState;
  if (Predicate.isTagged(left, "Select")) base = compoundStart(left, conn);
  else {
    const state = left.state;
    // INTERSECT binds tighter than UNION and EXCEPT, and ORDER BY / LIMIT apply to the whole.
    const wrap =
      Array.isReadonlyArrayNonEmpty(state.orderBy) ||
      isLimited(state) ||
      (op.startsWith("INTERSECT") && state.parts.some((part) => !part.op.startsWith("INTERSECT")));
    base = wrap ? compoundStart(left, conn) : state;
  }
  const operand = right[OperandId]();
  if (Predicate.isTagged(operand, "Select")) planOrdered(operand.state, base.keys);
  return new CompoundQuery({ ...base, parts: [...base.parts, { op, operand }] });
};

/**
 * Methods shared by selects and compound queries. Each combines this query
 * with `other`, which must select the same fields (types may only narrow).
 */
export interface SetOperations<
  Row,
  Outer extends string,
  A extends string = AnyMarker,
  Bound extends boolean = true,
> {
  /** `UNION`: rows of either query, without duplicates. */
  readonly union: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `UNION ALL`: rows of either query, duplicates kept. */
  readonly unionAll: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `INTERSECT`: rows in both. */
  readonly intersect: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `INTERSECT ALL` (Postgres). */
  readonly intersectAll: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q> | PostgresOnlyClause<Extract<A, OperandAllowed<Q>>>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `EXCEPT`: rows of this query that `other` does not return. */
  readonly except: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `EXCEPT ALL` (Postgres). */
  readonly exceptAll: <Q extends AnySetOperand>(
    other: Q & MatchingFields<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q> | PostgresOnlyClause<Extract<A, OperandAllowed<Q>>>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
}

/** Every dialect-only marker: what a query of unknown dialect accepts. */
export type AnyMarker = DialectTypes.PostgresOnly | DialectTypes.SqliteOnly;

/** The dialect-only markers a set operand's dialect accepts. */
export type OperandAllowed<Q> = Q extends {
  readonly _Allowed: (_: never) => infer A extends string;
}
  ? A
  : AnyMarker;

/**
 * Nothing when the markers `A` accept Postgres-only syntax, otherwise the
 * Postgres-only marker, which the query then requires and cannot be given:
 * running it fails to type check with `TableNotInQuery<"(Postgres only)">`.
 */
export type PostgresOnlyClause<A extends string> = DialectTypes.PostgresOnly extends A
  ? never
  : DialectTypes.PostgresOnly;

export const setOperations = (self: () => Operand): SetOperations<any, any, any, any> => ({
  union: (other) => combine(self(), "UNION", other),
  unionAll: (other) => combine(self(), "UNION ALL", other),
  intersect: (other) => combine(self(), "INTERSECT", other),
  intersectAll: (other) => combine(self(), "INTERSECT ALL", other),
  except: (other) => combine(self(), "EXCEPT", other),
  exceptAll: (other) => combine(self(), "EXCEPT ALL", other),
});

/** An ORDER BY term over a compound query's output fields: a key, or `[key, "desc"]`. */
export type CompoundOrder<Row> =
  | (keyof Row & string)
  | readonly [keyof Row & string, "asc" | "desc"];

/**
 * Selects combined with `union`, `unionAll`, `intersect` or `except`. Its
 * rows have the first select's fields; `orderBy` and `limit` apply to the
 * whole. It is also a subquery: `as(alias)`, `exists`, `inArray`...
 *
 *     const people = db.select({ name: users.name }).from(users)
 *       .unionAll(db.select({ name: authors.name }).from(authors))
 *       .orderBy("name")
 */
export class CompoundQuery<
  Row,
  Outer extends string,
  A extends string = AnyMarker,
  /** `false` when an operand comes from `Query.unbound`. */
  Bound extends boolean = true,
>
  extends Effectable.Class<
    ReadonlyArray<Row>,
    QueryError,
    ([Outer] extends [never] ? never : TableNotInQuery<Outer>) | Unbound<Bound>
  >
  implements Subquery<Row, Outer>, SetOperations<Row, Outer, A, Bound>
{
  /** Whether every operand is bound to a client (a phantom). */
  declare readonly _Bound: (_: never) => Bound;
  /** The dialect-only markers its clauses accept (a phantom: see `Dialect.Allowed`). */
  declare readonly _Allowed: (_: never) => A;

  constructor(private readonly state: CompoundState) {
    super();
  }

  private ops = setOperations(() => this[OperandId]());
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  union: SetOperations<Row, Outer, A, Bound>["union"] = this.ops.union as any;
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  unionAll: SetOperations<Row, Outer, A, Bound>["unionAll"] = this.ops.unionAll as any;
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  intersect: SetOperations<Row, Outer, A, Bound>["intersect"] = this.ops.intersect as any;
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  intersectAll: SetOperations<Row, Outer, A, Bound>["intersectAll"] = this.ops.intersectAll as any;
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  except: SetOperations<Row, Outer, A, Bound>["except"] = this.ops.except as any;
  // SAFETY: the set operations combine this query's state; `SetOperations` types them by its row.
  exceptAll: SetOperations<Row, Outer, A, Bound>["exceptAll"] = this.ops.exceptAll as any;

  orderBy(...terms: ReadonlyArray<CompoundOrder<Row>>): CompoundQuery<Row, Outer, A, Bound> {
    const order = terms.map((term) =>
      Predicate.isString(term)
        ? { key: term, direction: "ASC" as const }
        : { key: term[0], direction: term[1] === "desc" ? ("DESC" as const) : ("ASC" as const) },
    );
    return new CompoundQuery({ ...this.state, orderBy: [...this.state.orderBy, ...order] });
  }

  limit(count: number): CompoundQuery<Row, Outer, A, Bound> {
    return new CompoundQuery({ ...this.state, limit: Option.some(count) });
  }

  offset(count: number): CompoundQuery<Row, Outer, A, Bound> {
    return new CompoundQuery({ ...this.state, offset: Option.some(count) });
  }

  /** The combined rows as a source for FROM or a join, under `alias`. */
  as<const Alias extends string>(alias: Alias, options?: CteOptions): Derived<Alias, Row, Outer> {
    const body = compoundNode(this.state);
    const source = raw("(", body, ") AS ", identifier(alias));
    const table = Table.unsafeMakeDerived(alias, this.state.plan.fieldSchemas, {
      sqlName: "",
      source,
      cte: { body, recursive: false, ...definedKeys({ materialized: options?.materialized }) },
      reads: compoundSources(this.state),
    });
    // SAFETY: the table is built from this query's columns, named `A`, as the signature states.
    return table as any;
  }

  /** @internal */
  [OperandId](): Operand {
    return { _tag: "Compound", state: this.state };
  }

  /** @internal */
  [EmbedId](): Embedded {
    const { plan, keys } = this.state;
    return {
      kind: "select",
      sql: (dialect) => {
        const compiler = new Compiler(dialect);
        return inlineSql(compiler.done(renderCompound(compiler, this.state)), dialect);
      },
      fields: keys.map((key) => [key, plan.fieldSchemas[key] ?? Schema.Unknown] as const),
      sources: compoundSources(this.state),
    };
  }

  /** @internal */
  get [SubqueryTypeId](): Subquery<Row, Outer>[SubqueryTypeId] {
    // SAFETY: the subquery's node and columns come from this query's plan, which decodes `Row`.
    return {
      node: compoundNode(this.state),
      columns: Record.values(this.state.plan.fieldSchemas),
    } as any;
  }

  asEffect(): Effect.Effect<
    ReadonlyArray<Row>,
    QueryError,
    [Outer] extends [never] ? never : TableNotInQuery<Outer>
  > {
    const { plan } = this.state;
    // SAFETY: the plan's schema decodes `Row`; the requirement is type-level.
    return executeDecoded(
      this.state.conn,
      { operation: "SELECT" },
      (dialect) => {
        const compiler = new Compiler(dialect);
        return compiler.done(renderCompound(compiler, this.state));
      },
      plan.prepare,
      plan.schema,
      read(compoundKeys(this.state)),
    ) as any;
  }

  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    const compiler = new Compiler(dialect);
    return preview(compiler.done(renderCompound(compiler, this.state)));
  }
}

export const setFunction =
  (op: "union" | "unionAll" | "intersect" | "intersectAll" | "except" | "exceptAll") =>
  <Q extends AnySetOperand, Rest extends ReadonlyArray<AnySetOperand>>(
    first: Q,
    ...rest: Rest & {
      readonly [K in keyof Rest]: MatchingFields<OperandRow<Q>, OperandRow<Rest[K]>>;
    }
  ): CompoundQuery<
    OperandRow<Q>,
    OperandOuter<Q> | OperandOuter<Rest[number]>,
    AnyMarker,
    BothBound<OperandBound<Q>, Rest[number]>
  > => {
    if (Array.isReadonlyArrayEmpty(rest))
      throw new DeclarationError({ message: `${op} needs at least two queries` });
    let acc: any = first;
    Array.forEach(rest, (query) => {
      acc = acc[op](query);
    });
    return acc;
  };

/** `union(a, b, ...)`: the same as `a.union(b).union(...)`. */
export const union = setFunction("union");
export const unionAll = setFunction("unionAll");
export const intersect = setFunction("intersect");
export const intersectAll = setFunction("intersectAll");
export const except = setFunction("except");
export const exceptAll = setFunction("exceptAll");
