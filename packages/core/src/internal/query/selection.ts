/**
 * Selections and the type-level scope rules: which tables a query has, what its
 * clauses accept, and the requirement a field from a missing table adds.
 */
import * as Array from "effect/Array";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import type * as DialectTypes from "../../Dialect.ts";
import {
  type Aggregate,
  type AnyExpr,
  clauseNode,
  type Expr,
  type ExprTables,
  type ExprTypeId,
  type Nullable as NullableValue,
  type Node,
  type WindowMarker,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import type { SelectState } from "./state.ts";

export type Simplify<A> = { [K in keyof A]: A[K] } & {};

/**
 * A selection field: an expression, a whole table, or an object of fields,
 * which the row nests (`{ author: { id: users.id, name: users.name } }`).
 * A nested object is always an object: on an outer join its fields are
 * nullable, as they would be at the top level.
 */
export type SelectionField = AnyExpr | Table.AnyTable | NestedSelection;
export interface NestedSelection {
  readonly [key: string]: SelectionField;
}
export type Selection = Record<string, SelectionField>;

/**
 * A query's selection as a type parameter: `undefined` for `select()`, which
 * selects whole rows. It is a type-level marker, never a value at run time.
 */
export type MaybeSelection = Selection | undefined;

export type TablesMap = Record<string, Table.AnyTable>;

export type FieldTables<F> = F extends { readonly [ExprTypeId]: any }
  ? ExprTables<F>
  : F extends Table.AnyTable
    ? Table.Name<F>
    : F extends NestedSelection
      ? SelectionTables<F>
      : never;
export type SelectionTables<S> = { [K in keyof S]: FieldTables<S[K]> }[keyof S];

export type FieldResult<F, Nullable extends string> = F extends Table.AnyTable
  ? Table.Name<F> extends Nullable
    ? Option.Option<Table.Select<F>>
    : Table.Select<F>
  : F extends Aggregate<infer T, any>
    ? T
    : F extends Expr<infer T, infer Tb>
      ? [Extract<Tb, Nullable>] extends [never]
        ? T
        : NullableValue<T>
      : F extends NestedSelection
        ? SelectionResult<F, Nullable>
        : never;

export type SelectionResult<S, Nullable extends string> = Simplify<{
  readonly [K in keyof S]: FieldResult<S[K], Nullable>;
}>;

export type ImplicitResult<
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
> = Joined extends false
  ? Table.Select<TM[keyof TM]>
  : Simplify<{ readonly [K in keyof TM]: FieldResult<TM[K], Nullable> }>;

export type RowOf<
  Sel,
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
> = Sel extends Selection ? SelectionResult<Sel, Nullable> : ImplicitResult<TM, Nullable, Joined>;

/** The dialects of a query's tables. */
export type TablesDialects<TM extends TablesMap> = {
  [K in keyof TM]: TM[K] extends Table.AnyTable ? Table.Dialects<TM[K]> : never;
}[keyof TM];

/**
 * What a query's clauses accept: its tables' names, and the markers of the
 * dialect-only syntax its tables' dialect has (see `Dialect.Allowed`).
 */
export type InScope<TM extends TablesMap> = (keyof TM & string) | QueryAllowed<TM>;

/** The dialect-only markers a query over `TM` accepts. */
export type QueryAllowed<TM extends TablesMap> = 0 extends 1 & TM
  ? DialectTypes.PostgresOnly | DialectTypes.SqliteOnly
  : DialectTypes.Allowed<TablesDialects<TM>>;

/** What a join's `on` accepts: the scope with the joined table. */
export type JoinScope<TM extends TablesMap, T extends Table.AnyTable> = InScope<
  TM & { readonly [K in Table.Name<T>]: T }
>;

/**
 * The tables a grouping set (`ROLLUP`, `CUBE`, `GROUPING SETS`) groups by,
 * whose columns its subtotal rows hold NULL for.
 */
export type GroupingSetTables<E> = E extends { readonly [GroupingSetId]: infer L }
  ? L & string
  : never;

export const GroupingSetId: unique symbol = Symbol.for("effect-orm/Query/GroupingSet");
export type GroupingSetId = typeof GroupingSetId;

/** A `GROUP BY` item that groups by several sets of columns: `rollup`, `cube` or `groupingSets`. */
export type GroupingSet<L extends string> = Expr<unknown, L | DialectTypes.PostgresOnly> & {
  readonly [GroupingSetId]: L;
};

export interface JoinUsing<K extends string> {
  readonly _tag: "JoinUsing";
  readonly keys: ReadonlyArray<K>;
}

export interface NaturalJoin {
  readonly _tag: "NaturalJoin";
}

/**
 * `JOIN t USING (a, b)`, in place of a join's `on`: equal values of the
 * columns with these keys, which the joined table and a table before it both
 * have, under the same SQL name. `innerJoin(posts, using("authorId"))`. The
 * type checks the joined table's keys; the tables before it are checked when
 * the SQL is compiled.
 */
export const using = <const K extends string>(
  ...keys: readonly [K, ...Array<K>]
): JoinUsing<K> => ({ _tag: "JoinUsing", keys });

/**
 * `NATURAL JOIN`, in place of a join's `on`: equal values of every column
 * name the two sides share. Beware: a column added to either table later
 * changes the join.
 */
export const natural = (): NaturalJoin => ({ _tag: "NaturalJoin" });

export const joinCondition = (
  condition: AnyExpr | JoinUsing<string> | NaturalJoin,
): { on: Option.Option<Node>; using?: ReadonlyArray<string>; natural?: boolean } =>
  Predicate.isTagged(condition, "JoinUsing")
    ? { on: Option.none(), using: condition.keys }
    : Predicate.isTagged(condition, "NaturalJoin")
      ? { on: Option.none(), natural: true }
      : { on: Option.some(clauseNode("on", condition)) };

/** The SQL names of join `index`'s USING columns, checked against the tables before it. */
export const usingNames = (selectState: SelectState, index: number): ReadonlyArray<string> => {
  const join = Array.getUnsafe(selectState.joins, index);
  const joined = Table.meta(join.table);
  const before = [
    selectState.from,
    ...selectState.joins.slice(0, index).map((other) => other.table),
  ].map(Table.meta);
  return (join.using ?? []).map((key) => {
    const col = joined.columns[key];
    if (!col)
      throw new DeclarationError({ message: `using("${key}"): ${joined.name} has no such column` });
    if (!before.some((tableMeta) => tableMeta.columns[key]?.name === col.name))
      throw new DeclarationError({
        message: `using("${key}"): no table before ${joined.name} has a column ${key} named "${col.name}"`,
      });
    return col.name;
  });
};

/**
 * A requirement that can never be provided: a selected column belongs to a
 * table that is not in the query. Join the table to make it go away.
 */
export interface TableNotInQuery<out Name extends string> {
  readonly _TableNotInQuery: Name;
}

/**
 * A requirement that can never be provided: the statement comes from
 * `Query.unbound`, so it belongs to a definition (a view, a function or
 * trigger body) and has no database to run on. Render it with
 * `toSQL(dialect)`, embed it, or build it from a client to run it.
 */
export interface UnboundQuery {
  readonly _UnboundQuery: "UnboundQuery";
}

/** `UnboundQuery` when a statement is not bound to a client. */
export type Unbound<Bound extends boolean> = Bound extends true ? never : UnboundQuery;

/**
 * The tables a query reads but does not have: those of its selection, and
 * the outer tables it correlates with. A subquery's enclosing query must
 * provide them; a query run on its own cannot.
 */
/** A selection's tables that the query lacks. Window functions are allowed in a selection. */
export type FreeTables<Sel, Sources extends string, Outer extends string> = Exclude<
  (Sel extends Selection ? SelectionTables<Sel> : never) | Outer,
  Sources | WindowMarker
>;
export type Requirements<Sel, Sources extends string, Outer extends string = never> = [
  FreeTables<Sel, Sources, Outer>,
] extends [never]
  ? never
  : TableNotInQuery<FreeTables<Sel, Sources, Outer>>;
