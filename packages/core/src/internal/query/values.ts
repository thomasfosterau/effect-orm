import * as Option from "effect/Option";
import { definedKeys } from "../defined.ts";
import type { MutableRow, OpaqueColumns } from "../row.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type * as DialectTypes from "../../Dialect.ts";
import {
  type AnyCodec,
  identifier,
  nullable as nullableCodec,
  type Node,
  param,
  raw,
  SqlBoolean,
  variant,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import {
  type AnySetOperand,
  combine,
  compoundNode,
  compoundSources,
  compoundStart,
  type OperandDialects,
  OperandId,
  type OperandOuter,
  type OperandRow,
  operandSources,
  type MatchingFields,
} from "./compound.ts";
import type { Derived } from "./select.ts";
import type { Simplify } from "./selection.ts";

/** What `Query.values` takes for a column: a column builder (its codec and SQL type). */
export interface ValuesColumn<out T> {
  readonly schema: Schema.Codec<T, any, never, never>;
  readonly config: { readonly sqlType: string; readonly notNull: boolean };
  readonly _NotNull: boolean;
}

/** A column builder's value: NULL-able unless it is NOT NULL. */
export type ValuesColumnValue<C> = C extends {
  readonly schema: Schema.Codec<infer T, any, never, never>;
  readonly _NotNull: infer NN;
}
  ? NN extends true
    ? T
    : Option.Option<T>
  : never;

export type ValuesRow<C extends globalThis.Record<string, ValuesColumn<any>>> = {
  readonly [K in keyof C]: ValuesColumnValue<C[K]>;
};

/**
 * A `VALUES` list as a source: rows given in the query, with columns typed
 * by column builders, to select from or join like a subquery. Each value is
 * a parameter (cast to its column's type on Postgres).
 *
 *     const wanted = Query.values("wanted", { id: Column.integer(), label: Column.text() }, [
 *       { id: 1, label: "first" },
 *       { id: 3, label: "third" },
 *     ])
 *     db.select({ title: posts.title, label: wanted.label })
 *       .from(posts).innerJoin(wanted, eq(wanted.id, posts.id))
 */
export const values = <
  const A extends string,
  const C extends globalThis.Record<string, ValuesColumn<any>>,
>(
  alias: A,
  columns: C,
  rows: ReadonlyArray<ValuesRow<C>>,
): Derived<A, ValuesRow<C>, never, DialectTypes.DialectsOf<C[keyof C]["schema"]>> => {
  const entries: ReadonlyArray<readonly [string, ValuesColumn<any>]> = Record.toEntries(columns);
  const keys = entries.map(([key]) => key);
  if (Array.isReadonlyArrayEmpty(keys))
    throw new DeclarationError({ message: `Query.values("${alias}") needs a column` });
  const codec = (col: ValuesColumn<any>): AnyCodec =>
    col.config.notNull ? col.schema : nullableCodec(col.schema);
  if (Array.isReadonlyArrayEmpty(rows))
    throw new DeclarationError({ message: `Query.values("${alias}") needs a row` });
  const list = (cast: boolean): Node => {
    const parts: globalThis.Array<Node | string> = ["VALUES "];
    rows.forEach((row, index) => {
      parts.push(index ? ", (" : "(");
      entries.forEach(([key, col], position) => {
        // SAFETY: each row is a record of the declared column keys.
        const value = param((row as MutableRow)[key], codec(col));
        parts.push(
          ...(position ? [", "] : []),
          ...(cast ? ["CAST(", value, ` AS ${col.config.sqlType})`] : [value]),
        );
      });
      parts.push(")");
    });
    return raw(...parts);
  };
  const names = keys.map((key) => identifier(key));
  const commaNames = names.flatMap((name, index) => (index ? [", ", name] : [name]));
  // SQLite names a VALUES list's columns column1, column2... and can't rename
  // them in its alias: select them under the keys.
  const sqliteBody = raw(
    "SELECT ",
    ...names.flatMap((name, index) => [...(index ? [", "] : []), `column${index + 1} AS `, name]),
    " FROM (",
    list(false),
    ")",
  );
  const source = variant({
    postgres: raw("(", list(true), ") AS ", identifier(alias), "(", ...commaNames, ")"),
    sqlite: raw("(", sqliteBody, ") AS ", identifier(alias)),
  });
  const table = Table.unsafeMakeDerived(
    alias,
    Record.fromEntries(entries.map(([key, col]) => [key, codec(col)])),
    {
      sqlName: "",
      source,
    },
  );
  // SAFETY: the table is built from the declared columns, named `A`, as the signature states.
  return table as any;
};

/**
 * The order `SEARCH` gives a recursive CTE's rows (Postgres): sort by it, as
 * `orderBy(asc(cte.seq))`. Its value is a Postgres record or array of them.
 */
export type SearchOrder = unknown;
/** The path `CYCLE ... USING path` records (Postgres): the rows visited, as an array of records. */
export type CyclePath = unknown;

/** Options of `Query.recursive`. */
export type RecursiveOptions<
  Row,
  D extends string,
  Seq extends string,
  Mark extends string,
  Path extends string,
> = {
  /** `UNION` instead of `UNION ALL`: drops repeated rows, and so stops on cycles. */
  readonly distinct?: boolean;
} & ("postgres" extends D
  ? "sqlite" extends D
    ? {}
    : {
        /**
         * `SEARCH DEPTH|BREADTH FIRST BY cols SET seq` (Postgres): adds a
         * column, `set`, to sort the rows by in that order.
         */
        readonly search?: {
          readonly first: "depth" | "breadth";
          readonly by: ReadonlyArray<keyof Row & string>;
          readonly set: Seq & Fresh<Seq, Row>;
        };
        /**
         * `CYCLE cols SET mark USING path` (Postgres): stops when a row's
         * `by` columns repeat one on its path, and adds `set` (true on the
         * row that closed a cycle) and `using` (the path).
         */
        readonly cycle?: {
          readonly by: ReadonlyArray<keyof Row & string>;
          readonly set: Mark & Fresh<Mark, Row>;
          readonly using: Path & Fresh<Path, Row>;
        };
      }
  : {});

export type Fresh<K extends string, Row> = K extends keyof Row
  ? `${K} is already a field`
  : unknown;

/**
 * A recursive common table expression, `WITH RECURSIVE name AS (base UNION
 * ALL step)`: `step` reads the rows found so far through `self`, until it
 * returns none. Select from the result like any subquery; queries that read
 * it declare it in their `WITH` themselves. `{ distinct: true }` uses `UNION`,
 * which drops repeated rows (and so stops on cycles).
 *
 *     const subtree = Query.recursive(
 *       "subtree",
 *       db.select({ id: nodes.id, depth: sql<number>`0` }).from(nodes).where(eq(nodes.id, rootId)),
 *       (self) =>
 *         db.select({ id: nodes.id, depth: add(self.depth, 1) })
 *           .from(nodes).innerJoin(self, eq(nodes.parentId, self.id)),
 *     )
 *     db.select().from(subtree)
 */
export const recursive = <
  const A extends string,
  Q extends AnySetOperand,
  S extends AnySetOperand,
  const Seq extends string = never,
  const Mark extends string = never,
  const Path extends string = never,
>(
  name: A,
  base: Q,
  step: (
    self: Derived<A, OperandRow<Q>, never, OperandDialects<Q>>,
  ) => S & MatchingFields<OperandRow<Q>, OperandRow<S>>,
  options?: RecursiveOptions<NoInfer<OperandRow<Q>>, NoInfer<OperandDialects<Q>>, Seq, Mark, Path>,
): Derived<
  A,
  Simplify<
    OperandRow<Q> &
      OpaqueColumns<Seq> &
      Readonly<globalThis.Record<Mark, boolean>> &
      OpaqueColumns<Path>
  >,
  OperandOuter<Q> | Exclude<OperandOuter<S>, A>,
  OperandDialects<Q> | OperandDialects<S>
> => {
  const first = base[OperandId]();
  const start = compoundStart(first, first.state.conn);
  // `self` is the CTE by name: its rows so far.
  const self = Table.unsafeMakeDerived(name, start.plan.fieldSchemas, {
    sqlName: "",
    source: identifier(name),
    reads: operandSources(first),
  });
  // SAFETY: `self` is the CTE so far, with the base query's columns, as the step's parameter type
  // states.
  const combined = combine(first, options?.distinct ? "UNION" : "UNION ALL", step(self as any));
  // SAFETY: `search` and `cycle` are Postgres options whose shapes `RecursiveOptions` declares.
  const { search, cycle } = (options ?? {}) as {
    search?: { first: "depth" | "breadth"; by: ReadonlyArray<string>; set: string };
    cycle?: { by: ReadonlyArray<string>; set: string; using: string };
  };
  const fields = { ...start.plan.fieldSchemas };
  const columns = (keys: ReadonlyArray<string>) => {
    if (Array.isReadonlyArrayEmpty(keys))
      throw new DeclarationError({
        message: `Query.recursive("${name}"): SEARCH and CYCLE need columns`,
      });
    return keys.flatMap((key, index) => {
      if (!(key in start.plan.fieldSchemas))
        throw new DeclarationError({
          message: `Query.recursive("${name}"): ${key} is not one of its fields`,
        });
      return index === 0 ? [identifier(key)] : [", ", identifier(key)];
    });
  };
  const fresh = (key: string) => {
    if (key in fields)
      throw new DeclarationError({
        message: `Query.recursive("${name}"): ${key} is already a field`,
      });
    return identifier(key);
  };
  const parts: globalThis.Array<Node | string> = [];
  if (search) {
    parts.push(`SEARCH ${search.first === "depth" ? "DEPTH" : "BREADTH"} FIRST BY `);
    parts.push(...columns(search.by), " SET ", fresh(search.set));
    fields[search.set] = Schema.Unknown;
  }
  if (cycle) {
    if (parts.length) parts.push(" ");
    parts.push("CYCLE ", ...columns(cycle.by), " SET ", fresh(cycle.set));
    fields[cycle.set] = SqlBoolean;
    parts.push(" USING ", fresh(cycle.using));
    fields[cycle.using] = Schema.Unknown;
  }
  const clauses = parts.length ? raw(...parts) : undefined;
  const table = Table.unsafeMakeDerived(name, fields, {
    sqlName: "",
    source: identifier(name),
    cte: { body: compoundNode(combined["state"]), recursive: true, ...definedKeys({ clauses }) },
    reads: compoundSources(combined["state"]),
  });
  // SAFETY: the table is built from the recursive query's columns, named `A`, as the signature
  // states.
  return table as any;
};
