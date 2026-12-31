/**
 * A SELECT's state and rendering, shared by `SelectQuery`, set operations,
 * streaming and `INSERT ... SELECT`.
 */
import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Predicate from "effect/Predicate";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Schema from "effect/Schema";
import { type Connection, type Operation, read, type Target, write } from "../../Connection.ts";
import { type Compiled, Compiler, type Dialect } from "../../Dialect.ts";
import {
  type AnyExpr,
  isExpr,
  type Node,
  orderSuffix,
  param,
  type SubqueryNode,
  subquerySources,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import { sourceKeys } from "./keys.ts";
import {
  andAll,
  isFlatSelection,
  isNested,
  type Plan,
  planSelection,
  postgresOnly,
  renderFields,
  renderTable,
} from "./plan.ts";
import { type Selection, usingNames } from "./selection.ts";

/** @internal How `insert(...).select(query)` reads a select query. */
export const InsertSourceId: unique symbol = Symbol.for("effect-orm/Query/InsertSource");

/** What `insert(...).select(query)` reads from the query. */
export interface InsertSourceState {
  readonly state: SelectState;
}

export interface SelectState {
  readonly conn: Connection;
  readonly selection: Option.Option<Selection>;
  readonly from: Table.AnyTable;
  readonly joins: ReadonlyArray<{
    readonly kind: "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS";
    readonly lateral: boolean;
    readonly table: Table.AnyTable;
    readonly on: Option.Option<Node>;
    /** `USING (...)`: the columns' keys, instead of `on`. */
    readonly using?: ReadonlyArray<string>;
    /** `NATURAL`: every column name both sides have. */
    readonly natural?: boolean;
  }>;
  readonly where: ReadonlyArray<Node>;
  readonly groupBy: ReadonlyArray<Node>;
  /** The tables a grouping set groups by: NULL in its subtotal rows. */
  readonly groupingNullable?: ReadonlyArray<string>;
  readonly having: ReadonlyArray<Node>;
  readonly orderBy: ReadonlyArray<{
    readonly node: Node;
    readonly direction: "ASC" | "DESC";
    readonly nulls?: "first" | "last";
  }>;
  readonly limit: Option.Option<number>;
  readonly offset: Option.Option<number>;
  /** `true` for DISTINCT, expressions for DISTINCT ON (Postgres). */
  readonly distinct: boolean | ReadonlyArray<Node>;
  /** Set by `.primary()`: read from the primary even with replicas. */
  readonly primary: boolean;
  readonly lock: Option.Option<Lock>;
  /** Common table expressions: `WITH name AS (query), ...` (see `db.with`). */
  readonly ctes: ReadonlyArray<Table.AnyTable>;
}

/** Row lock strengths, strongest first. */
export type LockStrength = "update" | "no key update" | "share" | "key share";

export interface LockOptions<T extends Table.AnyTable = Table.AnyTable> {
  /** Fail at once instead of waiting for a row another transaction holds. */
  readonly noWait?: boolean;
  /** Leave out rows another transaction holds, e.g. to take jobs from a queue. */
  readonly skipLocked?: boolean;
  /** Lock only the rows of these tables of the query (by default, all of them). */
  readonly of?: T | ReadonlyArray<T>;
}

export interface Lock {
  readonly strength: LockStrength;
  readonly of: ReadonlyArray<string>;
  readonly wait: "" | " NOWAIT" | " SKIP LOCKED";
}

export const writeOf = (table: Table.AnyTable) => write(Table.meta(table).sqlName);

/** A select's span target: its table or view, unless it joins or reads a derived table. */
export const selectTarget = (selectState: SelectState): Target => {
  const name = Table.meta(selectState.from).sqlName;
  return Array.isReadonlyArrayEmpty(selectState.joins) && name !== ""
    ? { operation: "SELECT", collection: name }
    : { operation: "SELECT" };
};

export const mutationTarget = (operation: Operation, table: Table.AnyTable): Target => ({
  operation,
  collection: Table.meta(table).sqlName,
});

export const effectiveSelection = (selectState: SelectState): Selection => {
  if (Option.isSome(selectState.selection)) return selectState.selection.value;
  if (Array.isReadonlyArrayEmpty(selectState.joins)) return Table.meta(selectState.from).columns;
  const out: Selection = { [Table.meta(selectState.from).name]: selectState.from };
  Array.forEach(selectState.joins, (join) => {
    out[Table.meta(join.table).name] = join.table;
  });
  return out;
};

export const planSelect = (
  selectState: SelectState,
  aliasFor?: (path: ReadonlyArray<string>) => string,
) => planSelection(effectiveSelection(selectState), outerJoined(selectState), aliasFor);

export const renderDistinct = (compiler: Compiler, distinct: SelectState["distinct"]) => {
  if (distinct === false) return "";
  if (distinct === true) return "DISTINCT ";
  postgresOnly(compiler, "DISTINCT ON selects");
  return `DISTINCT ON (${distinct.map((node) => compiler.node(node)).join(", ")}) `;
};

export const renderLock = (compiler: Compiler, lock: Lock) => {
  if (compiler.dialect.name !== "postgres")
    throw new DeclarationError({
      message: `Row locks (FOR ${lock.strength.toUpperCase()}) are not supported on ${compiler.dialect.name}`,
    });
  const of = lock.of.length ? ` OF ${lock.of.map((text) => compiler.quote(text)).join(", ")}` : "";
  return ` FOR ${lock.strength.toUpperCase()}${of}${lock.wait}`;
};

/**
 * `WITH name AS (query), ...`: the query's CTEs, and any recursive one it
 * reads that isn't in scope yet (a recursive CTE has no other form).
 */
export const renderWith = (compiler: Compiler, selectState: SelectState): string => {
  const ctes = [...selectState.ctes];
  // Recursive and data-modifying CTEs are only valid in WITH: hoist them there.
  Array.forEach([selectState.from, ...selectState.joins.map((join) => join.table)], (anyTable) => {
    const cte = Table.meta(anyTable).cte;
    if ((cte?.recursive || cte?.writes) && !compiler.ctes.has(anyTable) && !ctes.includes(anyTable))
      ctes.push(anyTable);
  });
  const fresh = ctes.filter((cte) => !compiler.ctes.has(cte));
  if (Array.isReadonlyArrayEmpty(fresh)) return "";
  const recursive = fresh.some((anyTable) => Table.meta(anyTable).cte?.recursive);
  const parts = fresh.map((anyTable) => {
    const tableMeta = Table.meta(anyTable);
    if (!tableMeta.cte)
      throw new DeclarationError({
        message: `"${tableMeta.name}" is not a subquery: db.with takes query.as(name)`,
      });
    // A recursive body names itself; a plain one may name the CTEs before it.
    if (tableMeta.cte.recursive) compiler.ctes.add(anyTable);
    const materialized =
      tableMeta.cte.materialized === undefined
        ? ""
        : tableMeta.cte.materialized
          ? "MATERIALIZED "
          : "NOT MATERIALIZED ";
    if (tableMeta.cte.clauses) postgresOnly(compiler, "SEARCH and CYCLE clauses");
    const clauses = tableMeta.cte.clauses ? ` ${compiler.node(tableMeta.cte.clauses)}` : "";
    const sql = `${compiler.quote(tableMeta.name)} AS ${materialized}(${compiler.node(tableMeta.cte.body)})${clauses}`;
    compiler.ctes.add(anyTable);
    return sql;
  });
  return `WITH ${recursive ? "RECURSIVE " : ""}${parts.join(", ")} `;
};

/** The tables the data-modifying CTEs of a select write. */
export const cteWrites = (selectState: SelectState): ReadonlyArray<string> =>
  Array.dedupe(
    [...selectState.ctes, selectState.from, ...selectState.joins.map((join) => join.table)].flatMap(
      (anyTable) => {
        const writes = Table.meta(anyTable).cte?.writes;
        return writes ? [writes] : [];
      },
    ),
  );

/** How a select runs: on the primary when asked, when it locks, or when a CTE of it writes. */
export const selectAccess = (selectState: SelectState) =>
  read(
    keysOf(selectState),
    selectState.primary ||
      Option.isSome(selectState.lock) ||
      Array.isReadonlyArrayNonEmpty(cteWrites(selectState)),
  );

export const renderSelect = (compiler: Compiler, selectState: SelectState, plan: Plan): string => {
  let sql = `${renderWith(compiler, selectState)}SELECT ${renderDistinct(compiler, selectState.distinct)}${renderFields(compiler, plan, true)} FROM ${renderTable(compiler, selectState.from)}`;
  selectState.joins.forEach((join, index) => {
    if (join.lateral) postgresOnly(compiler, "LATERAL joins");
    const condition = join.using
      ? ` USING (${usingNames(selectState, index)
          .map((usingName) => compiler.quote(usingName))
          .join(", ")})`
      : Option.match(join.on, { onNone: () => "", onSome: (on) => ` ON ${compiler.node(on)}` });
    sql += ` ${join.natural ? "NATURAL " : ""}${join.kind} JOIN ${join.lateral ? "LATERAL " : ""}${renderTable(compiler, join.table)}${condition}`;
  });
  if (selectState.where.length) sql += ` WHERE ${andAll(compiler, selectState.where)}`;
  if (selectState.groupBy.length)
    sql += ` GROUP BY ${selectState.groupBy.map((node) => compiler.node(node)).join(", ")}`;
  if (selectState.having.length) sql += ` HAVING ${andAll(compiler, selectState.having)}`;
  if (selectState.orderBy.length)
    sql += ` ORDER BY ${selectState.orderBy.map((options) => `${compiler.node(options.node)}${orderSuffix(options)}`).join(", ")}`;
  sql += renderLimit(compiler, selectState.limit, selectState.offset);
  if (Option.isSome(selectState.lock)) sql += renderLock(compiler, selectState.lock.value);
  return sql;
};

/** `LIMIT ... OFFSET ...`, or nothing when neither is set. */
export const renderLimit = (
  compiler: Compiler,
  limit: Option.Option<number>,
  offset: Option.Option<number>,
): string =>
  Option.isNone(limit) && Option.isNone(offset)
    ? ""
    : ` LIMIT ${Option.match(limit, { onNone: () => compiler.dialect.noLimit, onSome: (count) => rowCount(compiler, count) })}${Option.match(offset, { onNone: () => "", onSome: (count) => ` OFFSET ${rowCount(compiler, count)}` })}`;

/**
 * A LIMIT or OFFSET. A subquery's is a literal: Postgres matches `DISTINCT ON`
 * and `GROUP BY` expressions by their text, and a parameter would give a
 * subquery used twice two different numbers. The statement's own is a
 * parameter, so that every page is the same prepared statement.
 */
const rowCount = (compiler: Compiler, count: number): string =>
  compiler.nested && Number.isFinite(count)
    ? compiler.dialect.literal(count)
    : compiler.node(param(count, Schema.Finite));

/** Whether a LIMIT or OFFSET is set. */
export const isLimited = (state: {
  readonly limit: Option.Option<number>;
  readonly offset: Option.Option<number>;
}): boolean => Option.isSome(state.limit) || Option.isSome(state.offset);

export const compileSelect =
  (selectState: SelectState, plan: Plan, inline = false) =>
  (dialect: Dialect): Compiled => {
    const compiler = new Compiler(dialect, inline);
    return compiler.done(renderSelect(compiler, selectState, plan));
  };

/** The SQL names of every table and view a query reads, through its subqueries too. */
export const sourcesOf = (selectState: SelectState): ReadonlyArray<string> =>
  readsOf(
    selectState,
    (anyTable) => (Table.meta(anyTable).sqlName === "" ? [] : [Table.qualifiedName(anyTable)]),
    subquerySources,
  );

/**
 * The `Reactivity` keys of the tables a query reads, through its subqueries
 * too: like `sourcesOf`, with each view replaced by the tables behind it.
 */
export const keysOf = (selectState: SelectState): ReadonlyArray<string> =>
  readsOf(selectState, sourceKeys, subqueryKeys);

export const subqueryKeys = (
  node: Node,
  acc: MutableHashSet.MutableHashSet<string> = MutableHashSet.empty(),
): MutableHashSet.MutableHashSet<string> => {
  switch (node._tag) {
    case "Subquery":
      Array.forEach(node.keys ?? node.sources, (key) => {
        MutableHashSet.add(acc, key);
      });
      break;
    case "Raw":
      Array.forEach(node.parts, (part) => {
        if (!Predicate.isString(part)) subqueryKeys(part, acc);
      });
      break;
    case "Variant":
      Array.forEach(Record.values(node.variants), (value) => {
        subqueryKeys(value, acc);
      });
      break;
  }
  return acc;
};

export const readsOf = (
  selectState: SelectState,
  names: (table: Table.AnyTable) => ReadonlyArray<string>,
  walk: (node: Node, acc: MutableHashSet.MutableHashSet<string>) => void,
): ReadonlyArray<string> => {
  const acc = MutableHashSet.empty<string>();
  const tables = [
    selectState.from,
    ...selectState.joins.map((join) => join.table),
    ...selectState.ctes,
  ];
  Array.forEach(tables, (table) => {
    const cte = Table.meta(table).cte;
    if (cte) walk(cte.body, acc);
    Array.forEach(names(table), (name) => {
      MutableHashSet.add(acc, name);
    });
    const source = Table.meta(table).source;
    if (source) walk(source, acc);
  });
  const nodes: globalThis.Array<Node> = [
    ...selectState.where,
    ...selectState.having,
    ...selectState.groupBy,
    ...selectState.orderBy.map((options) => options.node),
    ...selectState.joins.flatMap((join) => Option.toArray(join.on)),
    ...(globalThis.Array.isArray(selectState.distinct) ? selectState.distinct : []),
  ];
  const exprs = (sel: Selection): ReadonlyArray<AnyExpr> =>
    Record.values(sel).flatMap((value) =>
      Table.isTable(value) ? [] : isNested(value) ? exprs(value) : [value],
    );
  Array.forEach(exprs(effectiveSelection(selectState)), (field) => {
    nodes.push(field.selectNode ?? field.node);
  });
  Array.forEach(nodes, (node) => {
    walk(node, acc);
  });
  return [...acc];
};

export const subqueryNode = (selectState: SelectState, plan: Plan): SubqueryNode => ({
  _tag: "Subquery",
  render: (compiler) => renderSelect(compiler, selectState, plan),
  sources: sourcesOf(selectState),
  keys: keysOf(selectState),
});

/**
 * The tables on the nullable side of an outer join: a LEFT JOIN's table, the
 * tables before a RIGHT JOIN, and both sides of a FULL JOIN.
 */
export const outerJoined = (selectState: SelectState): MutableHashSet.MutableHashSet<string> => {
  const before: globalThis.Array<string> = [Table.meta(selectState.from).name];
  const nullable = MutableHashSet.empty<string>();
  Array.forEach(selectState.joins, (join) => {
    const name = Table.meta(join.table).name;
    if (join.kind === "RIGHT" || join.kind === "FULL")
      Array.forEach(before, (text) => {
        MutableHashSet.add(nullable, text);
      });
    if (join.kind === "LEFT" || join.kind === "FULL") MutableHashSet.add(nullable, name);
    before.push(name);
  });
  Array.forEach(selectState.groupingNullable ?? [], (text) => {
    MutableHashSet.add(nullable, text);
  });
  return nullable;
};

/**
 * A flat selection, its columns named by their keys (for views and
 * subqueries in FROM), or as `nameOf` maps them.
 */
export const planFlat = (
  selectState: SelectState,
  what: string,
  nameOf: (key: string, field: Option.Option<AnyExpr>) => string = (key) => key,
): Plan => {
  const selection = Option.getOrUndefined(Option.filter(selectState.selection, isFlatSelection));
  if (selection === undefined) {
    throw new DeclarationError({
      message: `${what} needs a flat selection: select({ a: t.a, ... })`,
    });
  }
  const names: globalThis.Record<string, string> = {};
  const keys = MutableHashMap.empty<string, string>();
  Array.forEach(Record.toEntries(selection), ([key, field]) => {
    const name = nameOf(key, Option.liftPredicate(field, isExpr));
    const other = MutableHashMap.get(keys, name);
    if (Option.isSome(other))
      throw new DeclarationError({
        message: `${what} names both "${other.value}" and "${key}" "${name}"`,
      });
    MutableHashMap.set(keys, name, key);
    names[key] = name;
  });
  return planSelection(selection, outerJoined(selectState), ([key = ""]) => names[key] ?? key);
};
