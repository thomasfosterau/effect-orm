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
export const selectTarget = (s: SelectState): Target => {
  const name = Table.meta(s.from).sqlName;
  return Array.isReadonlyArrayEmpty(s.joins) && name !== ""
    ? { operation: "SELECT", collection: name }
    : { operation: "SELECT" };
};

export const mutationTarget = (operation: Operation, table: Table.AnyTable): Target => ({
  operation,
  collection: Table.meta(table).sqlName,
});

export const effectiveSelection = (s: SelectState): Selection => {
  if (Option.isSome(s.selection)) return s.selection.value;
  if (Array.isReadonlyArrayEmpty(s.joins)) return Table.meta(s.from).columns;
  const out: Selection = { [Table.meta(s.from).name]: s.from };
  Array.forEach(s.joins, (j) => {
    out[Table.meta(j.table).name] = j.table;
  });
  return out;
};

export const planSelect = (s: SelectState, aliasFor?: (path: ReadonlyArray<string>) => string) =>
  planSelection(effectiveSelection(s), outerJoined(s), aliasFor);

export const renderDistinct = (c: Compiler, distinct: SelectState["distinct"]) => {
  if (distinct === false) return "";
  if (distinct === true) return "DISTINCT ";
  postgresOnly(c, "DISTINCT ON selects");
  return `DISTINCT ON (${distinct.map((n) => c.node(n)).join(", ")}) `;
};

export const renderLock = (c: Compiler, lock: Lock) => {
  if (c.dialect.name !== "postgres")
    throw new DeclarationError({
      message: `Row locks (FOR ${lock.strength.toUpperCase()}) are not supported on ${c.dialect.name}`,
    });
  const of = lock.of.length ? ` OF ${lock.of.map((t) => c.quote(t)).join(", ")}` : "";
  return ` FOR ${lock.strength.toUpperCase()}${of}${lock.wait}`;
};

/**
 * `WITH name AS (query), ...`: the query's CTEs, and any recursive one it
 * reads that isn't in scope yet (a recursive CTE has no other form).
 */
export const renderWith = (c: Compiler, s: SelectState): string => {
  const ctes = [...s.ctes];
  // Recursive and data-modifying CTEs are only valid in WITH: hoist them there.
  Array.forEach([s.from, ...s.joins.map((j) => j.table)], (t) => {
    const cte = Table.meta(t).cte;
    if ((cte?.recursive || cte?.writes) && !c.ctes.has(t) && !ctes.includes(t)) ctes.push(t);
  });
  const fresh = ctes.filter((t) => !c.ctes.has(t));
  if (Array.isReadonlyArrayEmpty(fresh)) return "";
  const recursive = fresh.some((t) => Table.meta(t).cte?.recursive);
  const parts = fresh.map((t) => {
    const m = Table.meta(t);
    if (!m.cte)
      throw new DeclarationError({
        message: `"${m.name}" is not a subquery: db.with takes query.as(name)`,
      });
    // A recursive body names itself; a plain one may name the CTEs before it.
    if (m.cte.recursive) c.ctes.add(t);
    const materialized =
      m.cte.materialized === undefined
        ? ""
        : m.cte.materialized
          ? "MATERIALIZED "
          : "NOT MATERIALIZED ";
    if (m.cte.clauses) postgresOnly(c, "SEARCH and CYCLE clauses");
    const clauses = m.cte.clauses ? ` ${c.node(m.cte.clauses)}` : "";
    const sql = `${c.quote(m.name)} AS ${materialized}(${c.node(m.cte.body)})${clauses}`;
    c.ctes.add(t);
    return sql;
  });
  return `WITH ${recursive ? "RECURSIVE " : ""}${parts.join(", ")} `;
};

/** The tables the data-modifying CTEs of a select write. */
export const cteWrites = (s: SelectState): ReadonlyArray<string> =>
  Array.dedupe(
    [...s.ctes, s.from, ...s.joins.map((j) => j.table)].flatMap((t) => {
      const w = Table.meta(t).cte?.writes;
      return w ? [w] : [];
    }),
  );

/** How a select runs: on the primary when asked, when it locks, or when a CTE of it writes. */
export const selectAccess = (s: SelectState) =>
  read(
    keysOf(s),
    s.primary || Option.isSome(s.lock) || Array.isReadonlyArrayNonEmpty(cteWrites(s)),
  );

export const renderSelect = (c: Compiler, s: SelectState, plan: Plan): string => {
  let sql = `${renderWith(c, s)}SELECT ${renderDistinct(c, s.distinct)}${renderFields(c, plan, true)} FROM ${renderTable(c, s.from)}`;
  s.joins.forEach((j, i) => {
    if (j.lateral) postgresOnly(c, "LATERAL joins");
    const condition = j.using
      ? ` USING (${usingNames(s, i)
          .map((n) => c.quote(n))
          .join(", ")})`
      : Option.match(j.on, { onNone: () => "", onSome: (on) => ` ON ${c.node(on)}` });
    sql += ` ${j.natural ? "NATURAL " : ""}${j.kind} JOIN ${j.lateral ? "LATERAL " : ""}${renderTable(c, j.table)}${condition}`;
  });
  if (s.where.length) sql += ` WHERE ${andAll(c, s.where)}`;
  if (s.groupBy.length) sql += ` GROUP BY ${s.groupBy.map((n) => c.node(n)).join(", ")}`;
  if (s.having.length) sql += ` HAVING ${andAll(c, s.having)}`;
  if (s.orderBy.length)
    sql += ` ORDER BY ${s.orderBy.map((o) => `${c.node(o.node)}${orderSuffix(o)}`).join(", ")}`;
  sql += renderLimit(c, s.limit, s.offset);
  if (Option.isSome(s.lock)) sql += renderLock(c, s.lock.value);
  return sql;
};

/** `LIMIT ... OFFSET ...`, or nothing when neither is set. */
export const renderLimit = (
  c: Compiler,
  limit: Option.Option<number>,
  offset: Option.Option<number>,
): string =>
  Option.isNone(limit) && Option.isNone(offset)
    ? ""
    : ` LIMIT ${Option.match(limit, { onNone: () => c.dialect.noLimit, onSome: (n) => rowCount(c, n) })}${Option.match(offset, { onNone: () => "", onSome: (n) => ` OFFSET ${rowCount(c, n)}` })}`;

/**
 * A LIMIT or OFFSET. A subquery's is a literal: Postgres matches `DISTINCT ON`
 * and `GROUP BY` expressions by their text, and a parameter would give a
 * subquery used twice two different numbers. The statement's own is a
 * parameter, so that every page is the same prepared statement.
 */
const rowCount = (c: Compiler, n: number): string =>
  c.nested && Number.isFinite(n) ? c.dialect.literal(n) : c.node(param(n, Schema.Finite));

/** Whether a LIMIT or OFFSET is set. */
export const isLimited = (s: {
  readonly limit: Option.Option<number>;
  readonly offset: Option.Option<number>;
}): boolean => Option.isSome(s.limit) || Option.isSome(s.offset);

export const compileSelect =
  (s: SelectState, plan: Plan, inline = false) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect, inline);
    return c.done(renderSelect(c, s, plan));
  };

/** The SQL names of every table and view a query reads, through its subqueries too. */
export const sourcesOf = (s: SelectState): ReadonlyArray<string> =>
  readsOf(
    s,
    (t) => (Table.meta(t).sqlName === "" ? [] : [Table.qualifiedName(t)]),
    subquerySources,
  );

/**
 * The `Reactivity` keys of the tables a query reads, through its subqueries
 * too: like `sourcesOf`, with each view replaced by the tables behind it.
 */
export const keysOf = (s: SelectState): ReadonlyArray<string> =>
  readsOf(s, sourceKeys, subqueryKeys);

export const subqueryKeys = (
  node: Node,
  acc: MutableHashSet.MutableHashSet<string> = MutableHashSet.empty(),
): MutableHashSet.MutableHashSet<string> => {
  switch (node._tag) {
    case "Subquery":
      Array.forEach(node.keys ?? node.sources, (k) => {
        MutableHashSet.add(acc, k);
      });
      break;
    case "Raw":
      Array.forEach(node.parts, (p) => {
        if (!Predicate.isString(p)) subqueryKeys(p, acc);
      });
      break;
    case "Variant":
      Array.forEach(Record.values(node.variants), (v) => {
        subqueryKeys(v, acc);
      });
      break;
  }
  return acc;
};

export const readsOf = (
  s: SelectState,
  names: (table: Table.AnyTable) => ReadonlyArray<string>,
  walk: (node: Node, acc: MutableHashSet.MutableHashSet<string>) => void,
): ReadonlyArray<string> => {
  const acc = MutableHashSet.empty<string>();
  const tables = [s.from, ...s.joins.map((j) => j.table), ...s.ctes];
  Array.forEach(tables, (t) => {
    const cte = Table.meta(t).cte;
    if (cte) walk(cte.body, acc);
    Array.forEach(names(t), (name) => {
      MutableHashSet.add(acc, name);
    });
    const source = Table.meta(t).source;
    if (source) walk(source, acc);
  });
  const nodes: globalThis.Array<Node> = [
    ...s.where,
    ...s.having,
    ...s.groupBy,
    ...s.orderBy.map((o) => o.node),
    ...s.joins.flatMap((j) => Option.toArray(j.on)),
    ...(globalThis.Array.isArray(s.distinct) ? s.distinct : []),
  ];
  const exprs = (sel: Selection): ReadonlyArray<AnyExpr> =>
    Record.values(sel).flatMap((f) => (Table.isTable(f) ? [] : isNested(f) ? exprs(f) : [f]));
  Array.forEach(exprs(effectiveSelection(s)), (field) => {
    nodes.push(field.selectNode ?? field.node);
  });
  Array.forEach(nodes, (n) => {
    walk(n, acc);
  });
  return [...acc];
};

export const subqueryNode = (s: SelectState, plan: Plan): SubqueryNode => ({
  _tag: "Subquery",
  render: (c) => renderSelect(c, s, plan),
  sources: sourcesOf(s),
  keys: keysOf(s),
});

/**
 * The tables on the nullable side of an outer join: a LEFT JOIN's table, the
 * tables before a RIGHT JOIN, and both sides of a FULL JOIN.
 */
export const outerJoined = (s: SelectState): MutableHashSet.MutableHashSet<string> => {
  const before: globalThis.Array<string> = [Table.meta(s.from).name];
  const nullable = MutableHashSet.empty<string>();
  Array.forEach(s.joins, (j) => {
    const name = Table.meta(j.table).name;
    if (j.kind === "RIGHT" || j.kind === "FULL")
      Array.forEach(before, (t) => {
        MutableHashSet.add(nullable, t);
      });
    if (j.kind === "LEFT" || j.kind === "FULL") MutableHashSet.add(nullable, name);
    before.push(name);
  });
  Array.forEach(s.groupingNullable ?? [], (t) => {
    MutableHashSet.add(nullable, t);
  });
  return nullable;
};

/**
 * A flat selection, its columns named by their keys (for views and
 * subqueries in FROM), or as `nameOf` maps them.
 */
export const planFlat = (
  s: SelectState,
  what: string,
  nameOf: (key: string, field: Option.Option<AnyExpr>) => string = (key) => key,
): Plan => {
  const selection = Option.getOrUndefined(Option.filter(s.selection, isFlatSelection));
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
  return planSelection(selection, outerJoined(s), ([key = ""]) => names[key] ?? key);
};
