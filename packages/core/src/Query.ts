/**
 * Query builders.
 *
 * Builders are immutable and every finished builder IS an `Effect`: there is
 * no `.execute()`, you `yield*` the query (or pipe it, retry it, race it...).
 *
 *     const rows = yield* db.select({ id: users.id, title: posts.title })
 *       .from(users)
 *       .leftJoin(posts, eq(posts.authorId, users.id))
 *       .where(eq(users.isAdmin, true))
 *     // ReadonlyArray<{ readonly id: number; readonly title: string | null }>
 *
 * Type-level guarantees:
 *
 * - `where`, `orderBy`, `groupBy`, `having` and join conditions only accept
 *   expressions over tables that are already in the query.
 * - Columns selected from a table that is not in the query surface as an
 *   unsatisfiable requirement, `TableNotInQuery<"posts">`, so the effect
 *   cannot be run until the table is joined.
 * - Outer joins make the joined table's columns nullable in the result.
 * - Joining the same table twice is rejected; use `Table.alias`.
 * - `update` and `deleteFrom` are not runnable until you say which rows:
 *   `.where(...)` or an explicit `.all()`.
 * - Errors are precise: inserts without `returning` cannot fail with a
 *   `DecodeError`, `.one()` adds `Cause.NoSuchElementError` (as
 *   `effect/sql`'s `SqlSchema.findOne` does).
 *
 * Reactivity: inserts, updates and deletes invalidate the `Reactivity` key
 * of their table (its SQL name), plus row keys (`{ users: [1] }`) when the
 * statement pins primary key values. Inside a transaction that happens at
 * the outermost commit, and not at all on rollback. A select's `.reactive()`
 * stream re-runs the query whenever a table it reads is invalidated.
 */
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Option from "effect/Option";
import type * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as EffectScope from "effect/Scope";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import {
  type Access,
  type Connection,
  DecodeError,
  type EncodeError,
  executeDecoded,
  executeRaw,
  type Operation,
  type Target,
  invalidate,
  type Keys,
  type BatchStep,
  BatchStepId,
  decodeRows,
  streamRaw,
  streamsNatively,
  toFragment,
  type QueryError,
  type WriteError,
  read,
  write,
  ReadFromPrimary,
} from "./Connection.ts";
import { classify, type ConstraintViolation } from "./DatabaseError.ts";
import { type Compiled, Compiler, type Dialect, inlineSql, quoteQualified } from "./Dialect.ts";
import type * as DialectTypes from "./Dialect.ts";
import {
  type Aggregate,
  type WindowMarker,
  type AnyCodec,
  type AnyExpr,
  type Expr,
  type ExprTables,
  bindTo,
  count,
  identifier,
  type ExprTypeId,
  isExpr,
  make as makeExpr,
  type Node,
  type OrderTerm,
  param,
  variant,
  type Predicate,
  raw,
  scalar,
  SqlBoolean,
  SqlNumber,
  type Subquery,
  SubqueryTypeId,
  type SubqueryNode,
  subquerySources,
  tablesOf,
  orderSuffix,
} from "./Expr.ts";
import type * as Database from "./Database.ts";
import type * as Json from "./Json.ts";
import * as Table from "./Table.ts";

type Simplify<A> = { [K in keyof A]: A[K] } & {};

// ---------------------------------------------------------------------------
// Selections
// ---------------------------------------------------------------------------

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

type TablesMap = Record<string, Table.AnyTable>;

type FieldTables<F> = F extends { readonly [ExprTypeId]: any }
  ? ExprTables<F>
  : F extends Table.AnyTable
    ? Table.Name<F>
    : F extends NestedSelection
      ? SelectionTables<F>
      : never;
type SelectionTables<S> = { [K in keyof S]: FieldTables<S[K]> }[keyof S];

type FieldResult<F, Nullable extends string> = F extends Table.AnyTable
  ? Table.Name<F> extends Nullable
    ? Table.Select<F> | null
    : Table.Select<F>
  : F extends Aggregate<infer T, any>
    ? T
    : F extends Expr<infer T, infer Tb>
      ? [Extract<Tb, Nullable>] extends [never]
        ? T
        : T | null
      : F extends NestedSelection
        ? SelectionResult<F, Nullable>
        : never;

export type SelectionResult<S, Nullable extends string> = Simplify<{
  readonly [K in keyof S]: FieldResult<S[K], Nullable>;
}>;

type ImplicitResult<
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
> = Joined extends false
  ? Table.Select<TM[keyof TM]>
  : Simplify<{ readonly [K in keyof TM]: FieldResult<TM[K], Nullable> }>;

type RowOf<
  Sel,
  TM extends TablesMap,
  Nullable extends string,
  Joined extends boolean,
> = Sel extends Selection ? SelectionResult<Sel, Nullable> : ImplicitResult<TM, Nullable, Joined>;

/** The dialects of a query's tables. */
type TablesDialects<TM extends TablesMap> = {
  [K in keyof TM]: TM[K] extends Table.AnyTable ? Table.Dialects<TM[K]> : never;
}[keyof TM];

/**
 * What a query's clauses accept: its tables' names, and the markers of the
 * dialect-only syntax its tables' dialect has (see `Dialect.Allowed`).
 */
export type InScope<TM extends TablesMap> = (keyof TM & string) | QueryAllowed<TM>;

/** The dialect-only markers a query over `TM` accepts. */
type QueryAllowed<TM extends TablesMap> = 0 extends 1 & TM
  ? DialectTypes.PostgresOnly | DialectTypes.SqliteOnly
  : DialectTypes.Allowed<TablesDialects<TM>>;

/** What a join's `on` accepts: the scope with the joined table. */
type JoinScope<TM extends TablesMap, T extends Table.AnyTable> = InScope<
  TM & { readonly [K in Table.Name<T>]: T }
>;

/**
 * The tables a grouping set (`ROLLUP`, `CUBE`, `GROUPING SETS`) groups by,
 * whose columns its subtotal rows hold NULL for.
 */
type GroupingSetTables<E> = E extends { readonly [GroupingSetId]: infer L } ? L & string : never;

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

const joinCondition = (
  condition: AnyExpr | JoinUsing<string> | NaturalJoin,
): { on: Node | undefined; using?: ReadonlyArray<string>; natural?: boolean } =>
  "_tag" in condition && condition._tag === "JoinUsing"
    ? { on: undefined, using: condition.keys }
    : "_tag" in condition && condition._tag === "NaturalJoin"
      ? { on: undefined, natural: true }
      : { on: (condition as AnyExpr).node };

/** The SQL names of join `i`'s USING columns, checked against the tables before it. */
const usingNames = (s: SelectState, i: number): ReadonlyArray<string> => {
  const join = s.joins[i]!;
  const joined = Table.meta(join.table);
  const before = [s.from, ...s.joins.slice(0, i).map((j) => j.table)].map(Table.meta);
  return join.using!.map((key) => {
    const col = joined.columns[key];
    if (!col) throw new Error(`using("${key}"): ${joined.name} has no such column`);
    if (!before.some((m) => m.columns[key]?.name === col.name))
      throw new Error(
        `using("${key}"): no table before ${joined.name} has a column ${key} named "${col.name}"`,
      );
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
type Unbound<Bound extends boolean> = Bound extends true ? never : UnboundQuery;

/**
 * The tables a query reads but does not have: those of its selection, and
 * the outer tables it correlates with. A subquery's enclosing query must
 * provide them; a query run on its own cannot.
 */
/** A selection's tables that the query lacks. Window functions are allowed in a selection. */
type FreeTables<Sel, Sources extends string, Outer extends string> = Exclude<
  (Sel extends Selection ? SelectionTables<Sel> : never) | Outer,
  Sources | WindowMarker
>;
type Requirements<Sel, Sources extends string, Outer extends string = never> = [
  FreeTables<Sel, Sources, Outer>,
] extends [never]
  ? never
  : TableNotInQuery<FreeTables<Sel, Sources, Outer>>;

// ---------------------------------------------------------------------------
// Selection plans: aliasing, row reshaping and decoding
// ---------------------------------------------------------------------------

interface Plan {
  readonly fields: ReadonlyArray<{ readonly alias: string; readonly node: Node }>;
  readonly fieldSchemas: Record<string, AnyCodec>;
  readonly prepare: (rows: ReadonlyArray<Record<string, unknown>>) => ReadonlyArray<unknown>;
  readonly schema: AnyCodec;
  /** `prepare`, then decode with `schema`. */
  readonly decode: (
    rows: ReadonlyArray<Record<string, unknown>>,
    sql: string,
  ) => Effect.Effect<ReadonlyArray<unknown>, DecodeError>;
}

/** A nested object of fields (not an expression, and not a table). */
const isNested = (field: SelectionField): field is NestedSelection =>
  !Table.isTable(field) && !isExpr(field);

/** Only expressions: no whole tables and no nested objects. */
export const isFlatSelection = (selection: Selection): boolean =>
  Object.values(selection).every((f) => !Table.isTable(f) && !isNested(f));

/**
 * Plans with the default aliases, by selection shape: a trie walked by each
 * field's key and value (a table, an expression, or a nested selection's
 * bounds), then by the outer-joined tables. A query built again for each run
 * gets the same plan, and so the same compiled decoder. Tables and
 * expressions are immutable, and the walk reads the selection as it is now,
 * so a reused plan is the one `buildPlan` would make.
 */
interface PlanNode {
  readonly next: Map<string, WeakMap<object, PlanNode>>;
  plans?: Map<string, Plan>;
}

const plans: PlanNode = { next: new Map() };
const nestedStart = {};
const nestedEnd = {};

const planNode = (selection: Selection): PlanNode => {
  let node = plans;
  const step = (key: string, value: object) => {
    let byValue = node.next.get(key);
    if (byValue === undefined) node.next.set(key, (byValue = new WeakMap()));
    let next = byValue.get(value);
    if (next === undefined) byValue.set(value, (next = { next: new Map() }));
    node = next;
  };
  const walk = (sel: Selection) => {
    for (const [key, field] of Object.entries(sel)) {
      if (isNested(field)) {
        step(key, nestedStart);
        walk(field);
        step(key, nestedEnd);
      } else step(key, field);
    }
  };
  walk(selection);
  return node;
};

const planSelection = (
  selection: Selection,
  nullable: ReadonlySet<string>,
  /**
   * Column aliases by selection path (`[key]`, or `[key, column]` for a
   * table). Without it, aliases are `c0`, `c1`...: short and collision free.
   */
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  if (aliasFor !== undefined) return buildPlan(selection, nullable, aliasFor);
  const node = planNode(selection);
  const key = nullable.size === 0 ? "" : [...nullable].sort().join("\0");
  let plan = node.plans?.get(key);
  if (plan === undefined) {
    plan = buildPlan(selection, nullable);
    (node.plans ??= new Map()).set(key, plan);
  }
  return plan;
};

const buildPlan = (
  selection: Selection,
  nullable: ReadonlySet<string>,
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  const fields: Array<{ alias: string; node: Node }> = [];
  const nextAlias = () => `c${fields.length}`;

  /** Plans one level: its row shaper, schema fields, and the aliases it reads. */
  const level = (
    sel: Selection,
    path: ReadonlyArray<string>,
  ): {
    shape: (raw: Record<string, unknown>) => Record<string, unknown>;
    schema: Record<string, Schema.Top>;
  } => {
    const shapers: Array<(raw: Record<string, unknown>, out: Record<string, unknown>) => void> = [];
    const schemaFields: Record<string, Schema.Top> = {};
    for (const [key, field] of Object.entries(sel)) {
      if (Table.isTable(field)) {
        const m = Table.meta(field);
        const cols = Object.values(m.columns).map((c) => {
          const alias = aliasFor ? aliasFor([...path, key, c.key]) : nextAlias();
          fields.push({ alias, node: c.selectNode ?? c.node });
          return { key: c.key, alias };
        });
        const isNullable = nullable.has(m.name);
        shapers.push((raw, out) => {
          if (isNullable && cols.every((c) => raw[c.alias] === null)) {
            out[key] = null;
            return;
          }
          const obj: Record<string, unknown> = {};
          for (const c of cols) obj[c.key] = raw[c.alias];
          out[key] = obj;
        });
        const s = Table.selectSchema(field);
        schemaFields[key] = isNullable ? Schema.NullOr(s) : s;
      } else if (isNested(field)) {
        // Always an object: its fields are nullable as they would be at the top.
        const inner = level(field, [...path, key]);
        shapers.push((raw, out) => {
          out[key] = inner.shape(raw);
        });
        schemaFields[key] = Schema.Struct(inner.schema);
      } else {
        const alias = aliasFor ? aliasFor([...path, key]) : nextAlias();
        fields.push({ alias, node: field.selectNode ?? field.node });
        shapers.push((raw, out) => {
          out[key] = raw[alias];
        });
        const isNullable =
          field.propagatesNull && [...tablesOf(field.node)].some((t) => nullable.has(t));
        schemaFields[key] = isNullable ? Schema.NullOr(field.schema) : field.schema;
      }
    }
    return {
      shape: (raw) => {
        const out: Record<string, unknown> = {};
        for (const shape of shapers) shape(raw, out);
        return out;
      },
      schema: schemaFields,
    };
  };

  const top = level(selection, []);
  const schema = Schema.Struct(top.schema) as unknown as AnyCodec;
  const prepare = (rows: ReadonlyArray<Record<string, unknown>>) => rows.map(top.shape);
  let decode: Plan["decode"] | undefined;
  return {
    fields,
    fieldSchemas: top.schema as Record<string, AnyCodec>,
    schema,
    prepare,
    get decode() {
      return (decode ??= decodeRows(prepare, schema));
    },
  };
};

const renderFields = (c: Compiler, plan: Plan, qualify: boolean) =>
  plan.fields.map((f) => `${c.node(f.node, qualify)} AS ${c.quote(f.alias)}`).join(", ");

/** The table's real, namespace-qualified name, for INSERT / UPDATE / DELETE. */
const quoteTable = (c: Compiler, table: Table.AnyTable) => {
  const m = Table.meta(table);
  return quoteQualified(c.dialect, m.namespace, m.sqlName);
};

const renderTable = (c: Compiler, table: Table.AnyTable) => {
  const m = Table.meta(table);
  if (c.ctes.has(table)) return c.quote(m.name);
  if (m.source) return c.node(m.source);
  const real = quoteQualified(c.dialect, m.namespace, m.sqlName);
  return m.sqlName === m.name ? real : `${real} AS ${c.quote(m.name)}`;
};

const andAll = (c: Compiler, nodes: ReadonlyArray<Node>, qualify = true) =>
  nodes
    .map((n) => (nodes.length > 1 ? `(${c.node(n, qualify)})` : c.node(n, qualify)))
    .join(" AND ");

/** Parameters as plain values, for `toSQL()`. */
export interface SqlPreview {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
}

const preview = (compiled: Compiled): SqlPreview => ({
  sql: compiled.sql,
  params: compiled.params,
});

// ---------------------------------------------------------------------------
// Embedding statements in DDL (function and trigger bodies)
// ---------------------------------------------------------------------------

export const EmbedId: unique symbol = Symbol.for("effect-orm/Query/Embed");
export type EmbedId = typeof EmbedId;

/**
 * @internal A statement rendered for a function or trigger body: its SQL
 * with values inlined as literals, the fields it returns (in order, for
 * `SELECT ... INTO` and loops over its rows), and the tables it reads and
 * writes (so the function is created after them).
 */
export interface Embedded {
  readonly kind: "select" | "insert" | "update" | "delete" | "merge";
  readonly sql: (dialect: Dialect) => string;
  readonly fields: ReadonlyArray<readonly [key: string, codec: AnyCodec]>;
  readonly sources: ReadonlyArray<string>;
}

/** A query that can be embedded in a function or trigger body. */
export interface Embeddable {
  readonly [EmbedId]: () => Embedded;
}

export const isEmbeddable = (u: unknown): u is Embeddable =>
  typeof u === "object" && u !== null && EmbedId in u;

const embedFields = (plan: Plan): Embedded["fields"] =>
  plan.fields.map((f) => [f.alias, plan.fieldSchemas[f.alias] ?? Schema.Unknown] as const);

/** The table a write targets, and the tables its expressions' subqueries read. */
const writeSources = (table: Table.AnyTable, nodes: ReadonlyArray<Node>) => {
  const acc = new Set<string>([Table.qualifiedName(table)]);
  for (const n of nodes) subquerySources(n, acc);
  return [...acc];
};

const valueNodes = (values: Record<string, unknown>): Array<Node> =>
  Object.values(values).flatMap((v) => (isExpr(v) ? [v.node] : []));

// ---------------------------------------------------------------------------
// Returning queries (shared by insert / update / delete)
// ---------------------------------------------------------------------------

/**
 * The rows a write returns. `D` is the dialects of the written table, which a
 * data-modifying CTE made from it (`.as(name)`) carries.
 */
export class ReturningQuery<
  Row,
  D extends string = never,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<ReadonlyArray<Row>, WriteError, Unbound<B>> {
  constructor(
    private readonly conn: Connection,
    private readonly table: Table.AnyTable,
    private readonly target: Target,
    private readonly renderWith: (plan: Plan) => (c: Compiler) => string,
    private readonly makePlan: (aliasFor?: (path: ReadonlyArray<string>) => string) => Plan,
    /** Static keys, or keys computed from the returned rows. */
    private readonly keys: Keys | ((rows: ReadonlyArray<unknown>) => Keys),
    private readonly access: Access,
    /** The tables the statement touches, for `Embedded.sources`. */
    private readonly sources: ReadonlyArray<string> = [],
    /**
     * Run when the statement runs, before it is rendered: `renderWith` for
     * the statement with its application-side defaults filled in.
     */
    private readonly prepare: Effect.Effect<
      (plan: Plan) => (c: Compiler) => string
    > = Effect.succeed(renderWith),
  ) {
    super();
  }
  private compileWith_(plan: Plan, render = this.renderWith) {
    return (dialect: Dialect): Compiled => {
      const c = new Compiler(dialect);
      return c.done(render(plan)(c));
    };
  }

  /**
   * A data-modifying common table expression (Postgres): the statement runs
   * once, in a `WITH` before the query that reads its returned rows, typed
   * like the rows `returning` gives. A select from it runs on the primary.
   *
   *     const moved = db.deleteFrom(posts).where(lt(posts.at, cutoff)).returning().as("moved")
   *     db.insert(archive).select(db.select().from(moved))
   */
  as<const A extends string>(
    this: "postgres" extends D
      ? ReturningQuery<Row, D, B>
      : { readonly "Data-modifying CTEs are Postgres only": never },
    alias: A,
  ): Derived<A, Row, never, D> {
    const self = this as ReturningQuery<Row, D, B>;
    const plan = self.makePlan(([key]) => key!);
    const body: SubqueryNode = {
      _tag: "Subquery",
      render: (c) => {
        postgresOnly(c, "Data-modifying CTEs");
        return self.renderWith(plan)(c);
      },
      sources: self.sources,
    };
    const table = Table.unsafeMakeDerived(alias, plan.fieldSchemas, {
      sqlName: "",
      // Only valid in WITH: a query that reads it hoists it there.
      source: identifier(alias),
      cte: { body, recursive: false, writes: Table.qualifiedName(self.table) },
      reads: [...new Set([Table.qualifiedName(self.table), ...self.sources])],
    });
    return table as any;
  }

  /** @internal */
  [EmbedId](): Embedded {
    const plan = this.makePlan(namedAliases);
    return {
      kind: this.target.operation.toLowerCase() as Embedded["kind"],
      sql: (dialect) => inlineSql(this.compileWith_(plan)(dialect), dialect),
      fields: embedFields(plan),
      sources: this.sources,
    };
  }
  asEffect(): Effect.Effect<ReadonlyArray<Row>, WriteError, never> {
    const plan = this.makePlan();
    return Effect.flatMap(this.prepare, (render) =>
      Effect.tap(
        executeDecoded(
          this.conn,
          this.target,
          this.compileWith_(plan, render),
          plan.prepare,
          plan.schema,
          this.access,
        ).pipe(classify(this.conn.dialect, [this.table])),
        (rows) =>
          invalidate(this.conn, typeof this.keys === "function" ? this.keys(rows) : this.keys),
      ),
    );
  }
  toSQL(dialect: Dialect = this.conn.dialect): SqlPreview {
    return preview(this.compileWith_(this.makePlan())(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(this.prepare, (render) =>
      toFragment(this.compileWith_(this.makePlan(namedAliases), render)(this.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<ReadonlyArray<Row>>> {
    const plan = this.makePlan();
    return Effect.map(this.prepare, (render) => ({
      conn: this.conn,
      compiled: this.compileWith_(plan, render)(this.conn.dialect),
      decode: plan.decode as BatchStep<ReadonlyArray<Row>>["decode"],
      keys: this.keys as BatchStep<unknown>["keys"],
      table: this.table,
      writes: this.access._tag === "write" ? this.access.table : undefined,
    }));
  }
}

/**
 * Aliases for a statement other code reads: the selection's keys, and
 * `key.column` for a selected table.
 */
const namedAliases = (path: ReadonlyArray<string>) => path.join(".");

const returningPlan =
  (table: Table.AnyTable, selection?: Record<string, AnyExpr>) =>
  (aliasFor?: (path: ReadonlyArray<string>) => string) =>
    planSelection(selection ?? Table.meta(table).columns, new Set(), aliasFor);

/**
 * The keys a `RETURNING` write invalidates. When the write did not pin its
 * rows' ids (an insert with a generated key, an update by another column)
 * but returns whole rows, the returned primary keys name the rows, so
 * row-level listeners (`["users:1"]`) hear about it too.
 */
const returningKeys =
  (table: Table.AnyTable, keys: Keys, selection: Record<string, AnyExpr> | undefined) =>
  (rows: ReadonlyArray<unknown>): Keys => {
    const pk = Table.primaryKey(table);
    if (!Array.isArray(keys) || selection !== undefined || !pk) return keys;
    return writeKeys(
      table,
      rows.map((r) => (r as Record<string, unknown>)[pk.key]),
    );
  };

// ---------------------------------------------------------------------------
// Reactivity keys
// ---------------------------------------------------------------------------

/** @internal On a view: the tables it reads, which are what invalidate it. */
export const SourceKeys: unique symbol = Symbol.for("effect-orm/SourceKeys");

/** The table keys a source is invalidated by: its SQL name, or a view's sources. */
const sourceKeys = (table: Table.AnyTable): ReadonlyArray<string> => {
  const keys = (table as { readonly [SourceKeys]?: ReadonlyArray<string> })[SourceKeys];
  if (keys) return keys;
  // Table-valued functions (e.g. `Json.elements`) have no SQL name.
  return Table.meta(table).sqlName === "" ? [] : [Table.qualifiedName(table)];
};

/** `pk = v` or `pk IN (v, ...)` with bound values, or a conjunction containing one. */
const pinnedIds = (pk: Table.AnyColumn, node: Node): ReadonlyArray<unknown> | undefined => {
  if (node._tag !== "Raw") return undefined;
  const parts = node.parts;
  const isPk = (p: string | Node | undefined) =>
    typeof p === "object" && p._tag === "Column" && p.table === pk.table && p.name === pk.name;
  if (parts.length === 3 && isPk(parts[0]) && parts[1] === " = ") {
    const v = parts[2]!;
    return typeof v === "object" && v._tag === "Param" ? [v.value] : undefined;
  }
  if (isPk(parts[0]) && parts[1] === " IN (" && parts[parts.length - 1] === ")") {
    const values: Array<unknown> = [];
    for (let i = 2; i < parts.length - 1; i += 2) {
      const v = parts[i]!;
      if (typeof v !== "object" || v._tag !== "Param") return undefined;
      if (i + 1 < parts.length - 1 && parts[i + 1] !== ", ") return undefined;
      values.push(v.value);
    }
    return values;
  }
  // `and(...)` renders as "(", p1, " AND ", p2, ..., ")".
  if (parts[0] === "(" && parts[parts.length - 1] === ")" && parts[2] === " AND ") {
    for (let i = 1; i < parts.length - 1; i += 2) {
      const p = parts[i]!;
      if (typeof p !== "object") return undefined;
      const ids = pinnedIds(pk, p);
      if (ids) return ids;
    }
  }
  return undefined;
};

/** Keys a write invalidates: its table, and rows when `ids` names them. */
const writeKeys = (table: Table.AnyTable, ids: ReadonlyArray<unknown> | undefined): Keys => {
  const name = Table.qualifiedName(table);
  return ids ? { [name]: ids } : [name];
};

const mutationKeys = (s: MutationState): Keys => {
  const pk = Table.primaryKey(s.table);
  let ids: ReadonlyArray<unknown> | undefined;
  if (pk) {
    for (const node of s.where) {
      ids = pinnedIds(pk, node);
      if (ids) break;
    }
  }
  return writeKeys(s.table, ids);
};

const insertKeys = (s: InsertState): Keys => {
  // Rows from a query: which keys they have is unknown, so the whole table
  // changes, and so do the tables its data-modifying CTEs write.
  if (s.select) return [...new Set([Table.qualifiedName(s.table), ...cteWrites(s.select)])];
  const pk = Table.primaryKey(s.table);
  const ids = pk ? s.rows.map((r) => r[pk.key]) : [];
  return writeKeys(
    s.table,
    pk && ids.every((id) => id !== undefined && id !== null) ? ids : undefined,
  );
};

/** Options for `.reactive()` and `.reactiveMailbox()`. */
export interface ReactiveOptions {
  /**
   * The `Reactivity` keys to listen to. Defaults to the SQL names of the
   * tables the query reads (a view's are the tables it reads). Row keys look
   * like `["users:1"]`, and only writes that pin that primary key value
   * (`where(eq(users.id, 1))`, inserts that give the id) invalidate them.
   */
  readonly keys?: Keys;
}

// ---------------------------------------------------------------------------
// SELECT
// ---------------------------------------------------------------------------

/** @internal How `insert(...).select(query)` reads a select query. */
export const InsertSourceId: unique symbol = Symbol.for("effect-orm/Query/InsertSource");

interface SelectState {
  readonly conn: Connection;
  readonly selection: Selection | undefined;
  readonly from: Table.AnyTable;
  readonly joins: ReadonlyArray<{
    readonly kind: "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS";
    readonly lateral: boolean;
    readonly table: Table.AnyTable;
    readonly on: Node | undefined;
    /** `USING (...)`: the columns' keys, instead of `on`. */
    readonly using?: ReadonlyArray<string> | undefined;
    /** `NATURAL`: every column name both sides have. */
    readonly natural?: boolean | undefined;
  }>;
  readonly where: ReadonlyArray<Node>;
  readonly groupBy: ReadonlyArray<Node>;
  /** The tables a grouping set groups by: NULL in its subtotal rows. */
  readonly groupingNullable?: ReadonlyArray<string> | undefined;
  readonly having: ReadonlyArray<Node>;
  readonly orderBy: ReadonlyArray<{
    readonly node: Node;
    readonly direction: "ASC" | "DESC";
    readonly nulls?: "first" | "last" | undefined;
  }>;
  readonly limit: number | undefined;
  readonly offset: number | undefined;
  /** `true` for DISTINCT, expressions for DISTINCT ON (Postgres). */
  readonly distinct: boolean | ReadonlyArray<Node>;
  /** Set by `.primary()`: read from the primary even with replicas. */
  readonly primary: boolean;
  readonly lock: Lock | undefined;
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

interface Lock {
  readonly strength: LockStrength;
  readonly of: ReadonlyArray<string>;
  readonly wait: "" | " NOWAIT" | " SKIP LOCKED";
}

const writeOf = (table: Table.AnyTable) => write(Table.meta(table).sqlName);

/** A select's span target: its table or view, unless it joins or reads a derived table. */
const selectTarget = (s: SelectState): Target => {
  const name = Table.meta(s.from).sqlName;
  return s.joins.length === 0 && name !== ""
    ? { operation: "SELECT", collection: name }
    : { operation: "SELECT" };
};

const mutationTarget = (operation: Operation, table: Table.AnyTable): Target => ({
  operation,
  collection: Table.meta(table).sqlName,
});

const effectiveSelection = (s: SelectState): Selection => {
  if (s.selection) return s.selection;
  if (s.joins.length === 0) return Table.meta(s.from).columns;
  const out: Selection = { [Table.meta(s.from).name]: s.from };
  for (const j of s.joins) out[Table.meta(j.table).name] = j.table;
  return out;
};

const planSelect = (s: SelectState, aliasFor?: (path: ReadonlyArray<string>) => string) =>
  planSelection(effectiveSelection(s), outerJoined(s), aliasFor);

const postgresOnly = (c: Compiler, what: string) => {
  if (c.dialect.name !== "postgres")
    throw new Error(`${what} are not supported on ${c.dialect.name}`);
};

const renderDistinct = (c: Compiler, distinct: SelectState["distinct"]) => {
  if (distinct === false) return "";
  if (distinct === true) return "DISTINCT ";
  postgresOnly(c, "DISTINCT ON selects");
  return `DISTINCT ON (${distinct.map((n) => c.node(n)).join(", ")}) `;
};

const renderLock = (c: Compiler, lock: Lock) => {
  if (c.dialect.name !== "postgres")
    throw new Error(
      `Row locks (FOR ${lock.strength.toUpperCase()}) are not supported on ${c.dialect.name}`,
    );
  const of = lock.of.length ? ` OF ${lock.of.map((t) => c.quote(t)).join(", ")}` : "";
  return ` FOR ${lock.strength.toUpperCase()}${of}${lock.wait}`;
};

/**
 * `WITH name AS (query), ...`: the query's CTEs, and any recursive one it
 * reads that isn't in scope yet (a recursive CTE has no other form).
 */
const renderWith = (c: Compiler, s: SelectState): string => {
  const ctes = [...s.ctes];
  // Recursive and data-modifying CTEs are only valid in WITH: hoist them there.
  for (const t of [s.from, ...s.joins.map((j) => j.table)]) {
    const cte = Table.meta(t).cte;
    if ((cte?.recursive || cte?.writes) && !c.ctes.has(t) && !ctes.includes(t)) ctes.push(t);
  }
  const fresh = ctes.filter((t) => !c.ctes.has(t));
  if (fresh.length === 0) return "";
  const recursive = fresh.some((t) => Table.meta(t).cte?.recursive);
  const parts = fresh.map((t) => {
    const m = Table.meta(t);
    if (!m.cte) throw new Error(`"${m.name}" is not a subquery: db.with takes query.as(name)`);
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
const cteWrites = (s: SelectState): ReadonlyArray<string> => [
  ...new Set(
    [...s.ctes, s.from, ...s.joins.map((j) => j.table)].flatMap((t) => {
      const w = Table.meta(t).cte?.writes;
      return w ? [w] : [];
    }),
  ),
];

/** How a select runs: on the primary when asked, when it locks, or when a CTE of it writes. */
const selectAccess = (s: SelectState) =>
  read(keysOf(s), s.primary || s.lock !== undefined || cteWrites(s).length > 0);

const renderSelect = (c: Compiler, s: SelectState, plan: Plan): string => {
  let sql = `${renderWith(c, s)}SELECT ${renderDistinct(c, s.distinct)}${renderFields(c, plan, true)} FROM ${renderTable(c, s.from)}`;
  s.joins.forEach((j, i) => {
    if (j.lateral) postgresOnly(c, "LATERAL joins");
    const condition = j.using
      ? ` USING (${usingNames(s, i)
          .map((n) => c.quote(n))
          .join(", ")})`
      : j.on
        ? ` ON ${c.node(j.on)}`
        : "";
    sql += ` ${j.natural ? "NATURAL " : ""}${j.kind} JOIN ${j.lateral ? "LATERAL " : ""}${renderTable(c, j.table)}${condition}`;
  });
  if (s.where.length) sql += ` WHERE ${andAll(c, s.where)}`;
  if (s.groupBy.length) sql += ` GROUP BY ${s.groupBy.map((n) => c.node(n)).join(", ")}`;
  if (s.having.length) sql += ` HAVING ${andAll(c, s.having)}`;
  if (s.orderBy.length)
    sql += ` ORDER BY ${s.orderBy.map((o) => `${c.node(o.node)}${orderSuffix(o)}`).join(", ")}`;
  if (s.limit !== undefined || s.offset !== undefined) {
    sql += ` LIMIT ${s.limit === undefined ? c.dialect.noLimit : c.node(param(s.limit, Schema.Number))}`;
    if (s.offset !== undefined) sql += ` OFFSET ${c.node(param(s.offset, Schema.Number))}`;
  }
  if (s.lock) sql += renderLock(c, s.lock);
  return sql;
};

const compileSelect =
  (s: SelectState, plan: Plan, inline = false) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect, inline);
    return c.done(renderSelect(c, s, plan));
  };

/** The SQL names of every table and view a query reads, through its subqueries too. */
const sourcesOf = (s: SelectState): ReadonlyArray<string> =>
  readsOf(
    s,
    (t) => (Table.meta(t).sqlName === "" ? [] : [Table.qualifiedName(t)]),
    subquerySources,
  );

/**
 * The `Reactivity` keys of the tables a query reads, through its subqueries
 * too: like `sourcesOf`, with each view replaced by the tables behind it.
 */
const keysOf = (s: SelectState): ReadonlyArray<string> => readsOf(s, sourceKeys, subqueryKeys);

const subqueryKeys = (node: Node, acc: Set<string> = new Set()): Set<string> => {
  switch (node._tag) {
    case "Subquery":
      for (const k of node.keys ?? node.sources) acc.add(k);
      break;
    case "Raw":
      for (const p of node.parts) if (typeof p !== "string") subqueryKeys(p, acc);
      break;
    case "Variant":
      for (const v of Object.values(node.variants)) subqueryKeys(v, acc);
      break;
  }
  return acc;
};

const readsOf = (
  s: SelectState,
  names: (table: Table.AnyTable) => ReadonlyArray<string>,
  walk: (node: Node, acc: Set<string>) => unknown,
): ReadonlyArray<string> => {
  const acc = new Set<string>();
  const tables = [s.from, ...s.joins.map((j) => j.table), ...s.ctes];
  for (const t of tables) {
    const cte = Table.meta(t).cte;
    if (cte) walk(cte.body, acc);
    for (const name of names(t)) acc.add(name);
    const source = Table.meta(t).source;
    if (source) walk(source, acc);
  }
  const nodes: Array<Node> = [
    ...s.where,
    ...s.having,
    ...s.groupBy,
    ...s.orderBy.map((o) => o.node),
    ...s.joins.flatMap((j) => (j.on ? [j.on] : [])),
    ...(Array.isArray(s.distinct) ? s.distinct : []),
  ];
  const exprs = (sel: Selection): ReadonlyArray<AnyExpr> =>
    Object.values(sel).flatMap((f) => (Table.isTable(f) ? [] : isNested(f) ? exprs(f) : [f]));
  for (const field of exprs(effectiveSelection(s))) nodes.push(field.selectNode ?? field.node);
  for (const n of nodes) walk(n, acc);
  return [...acc];
};

const subqueryNode = (s: SelectState, plan: Plan): SubqueryNode => ({
  _tag: "Subquery",
  render: (c) => renderSelect(c, s, plan),
  sources: sourcesOf(s),
  keys: keysOf(s),
});

/**
 * The tables on the nullable side of an outer join: a LEFT JOIN's table, the
 * tables before a RIGHT JOIN, and both sides of a FULL JOIN.
 */
const outerJoined = (s: SelectState): Set<string> => {
  const before: Array<string> = [Table.meta(s.from).name];
  const nullable = new Set<string>();
  for (const j of s.joins) {
    const name = Table.meta(j.table).name;
    if (j.kind === "RIGHT" || j.kind === "FULL") for (const t of before) nullable.add(t);
    if (j.kind === "LEFT" || j.kind === "FULL") nullable.add(name);
    before.push(name);
  }
  for (const t of s.groupingNullable ?? []) nullable.add(t);
  return nullable;
};

/** A flat selection, its columns named by their keys (for views and subqueries in FROM). */
const planFlat = (s: SelectState, what: string): Plan => {
  const selection = s.selection;
  if (!selection || !isFlatSelection(selection)) {
    throw new Error(`${what} needs a flat selection: select({ a: t.a, ... })`);
  }
  return planSelection(selection, outerJoined(s), ([key]) => key!);
};

type DuplicateTableError<N extends string> =
  `Table "${N}" is already in this query. Use Table.alias for self joins.`;
type NotInDatabaseError<N extends string> = `Table "${N}" is not part of this query's database.`;
type MissingSourceError<N extends string> =
  `This source reads table "${N}": join it before this source.`;
/** A table-valued source (e.g. `Json.elements`) reads tables that must already be in the query. */
type SourceDeps<T, Sources extends string> = T extends {
  readonly [Json.SourceDepsTypeId]: (_: never) => infer D extends string;
}
  ? [Exclude<D, Sources>] extends [never]
    ? T
    : MissingSourceError<Exclude<D, Sources>>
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
  Row,
  Deps extends string = never,
  D extends string = never,
> = Table.Table<A, Table.DerivedColumns<A, Row>, never> & {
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
  readonly materialized?: boolean | undefined;
}

/** What `db.with` takes: an uncorrelated subquery source, `query.as(name)` or `Query.recursive`. */
export type CteSource = Table.AnyTable & { readonly [LateralTypeId]: (_: never) => never };

/** The first name among `Cs` that another of them has too. */
type DuplicateCteName<Cs> = Cs extends readonly [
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
type LateralDeps<T> = T extends { readonly [LateralTypeId]: (_: never) => infer D extends string }
  ? D
  : never;

type NeedsLateralError =
  "This subquery is correlated: join it with innerJoinLateral, leftJoinLateral or crossJoinLateral.";

type JoinTarget<T extends Table.AnyTable, Sources extends string, DB extends string> = [
  LateralDeps<T>,
] extends [never]
  ? JoinTable<T, Sources, DB>
  : NeedsLateralError;
type JoinTable<T extends Table.AnyTable, Sources extends string, DB extends string> =
  Table.SqlName<T> extends DB
    ? Table.Name<T> extends Sources
      ? DuplicateTableError<Table.Name<T>>
      : SourceDeps<T, Sources>
    : NotInDatabaseError<Table.SqlName<T>>;

/** A LATERAL join target: a subquery (or table-valued function) that may read the tables before it. */
type LateralTarget<T extends Table.AnyTable, Sources extends string> = [
  DialectTypes.PostgresOnly,
] extends [Sources]
  ? LateralSubquery<T, Sources>
  : "LATERAL joins are Postgres only";
type LateralSubquery<T extends Table.AnyTable, Sources extends string> = [
  Table.SqlName<T>,
] extends [never]
  ? Table.Name<T> extends Sources
    ? DuplicateTableError<Table.Name<T>>
    : [Exclude<LateralDeps<T>, Sources>] extends [never]
      ? SourceDeps<T, Sources>
      : MissingSourceError<Exclude<LateralDeps<T>, Sources>>
  : "A LATERAL join takes a subquery: query.as(alias).";

type SelectSetOperations<
  Sel extends Selection | undefined,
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
  Sel extends Selection | undefined,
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

  private ops = setOperations(() => ({ _tag: "Select", state: this.state }));
  union: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["union"] = this.ops
    .union as any;
  unionAll: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["unionAll"] = this.ops
    .unionAll as any;
  intersect: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["intersect"] = this.ops
    .intersect as any;
  intersectAll: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["intersectAll"] = this
    .ops.intersectAll as any;
  except: SelectSetOperations<Sel, TM, Nullable, Joined, Outer, Bound>["except"] = this.ops
    .except as any;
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
    return this as any;
  }

  where(
    predicate: Predicate<InScope<TM> | Outer>,
  ): SelectQuery<Sel, TM, Nullable, Joined, DB, Outer, Bound> {
    return this.with({ where: [...this.state.where, predicate.node] });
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
      joins: [...this.state.joins, { kind: "CROSS", lateral: false, table, on: undefined }],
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
      joins: [...this.state.joins, { kind: "INNER", lateral: true, table, on: on.node }],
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
      joins: [...this.state.joins, { kind: "LEFT", lateral: true, table, on: on.node }],
    });
  }

  /** `CROSS JOIN LATERAL`: every row of the subquery, run for each row before it. */
  crossJoinLateral<T extends Table.AnyTable>(
    table: T & LateralTarget<T, InScope<TM>>,
  ): SelectQuery<Sel, TM & { readonly [K in Table.Name<T>]: T }, Nullable, true, DB, Outer, Bound> {
    return this.with({
      joins: [...this.state.joins, { kind: "CROSS", lateral: true, table, on: undefined }],
    });
  }

  orderBy(
    ...terms: ReadonlyArray<
      | OrderTerm<InScope<TM> | Outer | WindowMarker>
      | Expr<unknown, InScope<TM> | Outer | WindowMarker>
    >
  ): this {
    const order = terms.map((t) =>
      isExpr(t)
        ? { node: t.node, direction: "ASC" as const }
        : { node: t.expr.node, direction: t.direction, nulls: t.nulls },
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
    const sets = exprs.filter((e) => GroupingSetId in e);
    return this.with({
      groupBy: [...this.state.groupBy, ...exprs.map((e) => e.node)],
      ...(sets.length
        ? {
            groupingNullable: [
              ...(this.state.groupingNullable ?? []),
              ...sets.flatMap((e) => [...tablesOf(e.node)]),
            ],
          }
        : {}),
    });
  }

  having(predicate: Predicate<InScope<TM> | Outer>): this {
    return this.with({ having: [...this.state.having, predicate.node] });
  }

  limit(n: number): this {
    return this.with({ limit: n });
  }

  offset(n: number): this {
    return this.with({ offset: n });
  }

  /**
   * Read from the primary, even with read replicas. Reads already go to the
   * primary inside a transaction and once the request wrote a table they read.
   */
  primary(): this {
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
      throw new Error("A row lock takes noWait or skipLocked, not both");
    const of: ReadonlyArray<Table.AnyTable> =
      options.of === undefined ? [] : Array.isArray(options.of) ? options.of : [options.of];
    return this.with({
      lock: {
        strength,
        of: of.map((t) => Table.meta(t).name),
        wait: options.noWait ? " NOWAIT" : options.skipLocked ? " SKIP LOCKED" : "",
      },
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
    const body = subqueryNode(this.state, plan);
    const source = raw("(", body, ") AS ", identifier(alias));
    const table = Table.unsafeMakeDerived(alias, plan.fieldSchemas, {
      sqlName: "",
      source,
      cte: { body, recursive: false, materialized: options?.materialized },
      reads: sourcesOf(this.state),
    });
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

  /** @internal What `insert(...).select(query)` inserts. */
  [InsertSourceId](): { readonly state: SelectState } {
    return { state: this.state };
  }

  /** @internal What `exists`, `inArray` and `scalar` render. */
  get [SubqueryTypeId](): Subquery<
    RowOf<Sel, TM, Nullable, Joined>,
    FreeTables<Sel, InScope<TM>, Outer>
  >[SubqueryTypeId] {
    const plan = planSelect(this.state);
    const flat = isFlatSelection(effectiveSelection(this.state));
    return {
      node: subqueryNode(this.state, plan),
      // A whole table is several columns, whatever its key count.
      columns: flat ? Object.values(plan.fieldSchemas) : [],
    } as any;
  }

  /** The first row, if any. */
  first(): Effect.Effect<
    Option.Option<RowOf<Sel, TM, Nullable, Joined>>,
    QueryError,
    Requirements<Sel, InScope<TM>, Outer> | Unbound<Bound>
  > {
    return Effect.map(this.limit(1).asEffect(), Arr.head) as any;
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
    const q = this.limit(1);
    return Effect.flatMap(q.asEffect(), (rows) =>
      rows.length > 0
        ? Effect.succeed(rows[0])
        : Effect.fail(new Cause.NoSuchElementError(`No row returned by: ${q.toSQL().sql}`)),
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
    return this.state.conn.reactivity.query(this.reactiveKeys(options), this.fromPrimary()) as any;
  }

  private reactiveKeys(options: ReactiveOptions | undefined): Keys {
    return options?.keys ?? keysOf(this.state);
  }

  private fromPrimary() {
    return Effect.provideService(this.asEffect(), ReadFromPrimary, true);
  }

  /** @internal What `View.make` needs: the SQL with inlined values, and the column schemas. */
  viewDefinition(): ViewDefinition {
    const plan = planFlat(this.state, "A view");
    return {
      sql: (dialect) => compileSelect(this.state, plan, true)(dialect).sql,
      columns: plan.fieldSchemas,
      sources: sourcesOf(this.state),
      keys: keysOf(this.state),
    };
  }
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

export interface StreamOptions {
  /**
   * Rows per page where the driver cannot stream (SQLite) and the query is
   * read in pages. Default 1000. Ignored on Postgres.
   */
  readonly pageSize?: number | undefined;
}

const decodeRow = (plan: Plan, sql: string) => {
  const decode = Schema.decodeUnknownEffect(plan.schema);
  return (row: Record<string, unknown>) =>
    decode(plan.prepare([row])[0]).pipe(
      Effect.mapError((cause) => new DecodeError({ cause, sql })),
    );
};

const streamSelect = (
  s: SelectState,
  options: StreamOptions,
): Stream.Stream<unknown, QueryError> => {
  const access = selectAccess(s);
  if (streamsNatively(s.conn.dialect)) {
    const plan = planSelect(s);
    const compile = compileSelect(s, plan);
    const decode = decodeRow(plan, compile(s.conn.dialect).sql);
    return streamRaw(s.conn, selectTarget(s), compile, access).pipe(Stream.mapEffect(decode));
  }
  const pageSize = options.pageSize ?? 1000;
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new Error(`stream({ pageSize }) must be a positive integer, got ${pageSize}`);
  const keys = keysetKeys(s);
  if (keys === undefined) {
    // No total order to seek by: read the whole result, then stream it.
    const plan = planSelect(s);
    return Stream.fromIterableEffect(
      executeDecoded(
        s.conn,
        selectTarget(s),
        compileSelect(s, plan),
        plan.prepare,
        plan.schema,
        access,
      ),
    );
  }
  return streamPages(s, keys, pageSize);
};

interface KeysetKey {
  readonly node: Node;
  readonly direction: "ASC" | "DESC";
}

/**
 * The ordering keyset pagination seeks by: the query's ORDER BY, then the
 * primary key columns it leaves out. `undefined` when that is not a total
 * order the seek predicate can follow (joins, grouping, nullable keys...).
 */
const keysetKeys = (s: SelectState): ReadonlyArray<KeysetKey> | undefined => {
  if (s.joins.length || s.groupBy.length || s.having.length || s.distinct) return undefined;
  const m = Table.meta(s.from);
  if (m.source) return undefined;
  const pk = Table.primaryKeyColumns(s.from);
  if (pk.length === 0) return undefined;
  const columns = Object.values(m.columns);
  const columnOf = (node: Node) =>
    node._tag === "Column" && node.table === m.name
      ? columns.find((c) => c.name === node.name)
      : undefined;
  const keys: Array<KeysetKey> = [];
  const seen = new Set<string>();
  for (const o of s.orderBy) {
    const c = columnOf(o.node);
    if (!c || !(c.config.notNull || c.config.primaryKey || pk.includes(c))) return undefined;
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    keys.push({ node: c.node, direction: o.direction });
  }
  for (const c of pk) if (!seen.has(c.name)) keys.push({ node: c.node, direction: "ASC" });
  return keys;
};

/** Already encoded values, read back from the driver: bound as they are. */
const AsIs = Schema.Unknown as unknown as AnyCodec;

/** Rows after `values` in the keyset order: `(k0 > v0) OR (k0 = v0 AND k1 > v1) ...`. */
const seekPredicate = (keys: ReadonlyArray<KeysetKey>, values: ReadonlyArray<unknown>): Node => {
  const terms = keys.map((key, i) => {
    const parts: Array<string | Node> = [];
    for (let j = 0; j < i; j++) parts.push(keys[j]!.node, " = ", param(values[j], AsIs), " AND ");
    parts.push(key.node, key.direction === "ASC" ? " > " : " < ", param(values[i], AsIs));
    return raw("(", ...parts, ")");
  });
  return raw(...terms.flatMap((t, i) => (i === 0 ? [t] : [" OR ", t])));
};

interface PageState {
  readonly after: ReadonlyArray<unknown> | undefined;
  readonly remaining: number | undefined;
}

const streamPages = (
  s: SelectState,
  keys: ReadonlyArray<KeysetKey>,
  pageSize: number,
): Stream.Stream<unknown, QueryError> => {
  const base = planSelect(s);
  const keyAlias = (i: number) => `k${i}`;
  // The selection, plus the ordering keys as they are stored, to seek from.
  const plan: Plan = {
    ...base,
    fields: [...base.fields, ...keys.map((k, i) => ({ alias: keyAlias(i), node: k.node }))],
  };
  const orderBy = keys.map((k) => ({ node: k.node, direction: k.direction }));
  const page = (state: PageState) => {
    const limit = state.remaining === undefined ? pageSize : Math.min(pageSize, state.remaining);
    const first = state.after === undefined;
    const pageState: SelectState = {
      ...s,
      where: first ? s.where : [...s.where, seekPredicate(keys, state.after!)],
      orderBy,
      limit,
      offset: first ? s.offset : undefined,
    };
    const compile = compileSelect(pageState, plan);
    return Effect.flatMap(
      executeRaw(s.conn, selectTarget(s), compile, selectAccess(s)),
      ({ rows, sql }) =>
        Effect.map(plan.decode(rows, sql), (decoded) => {
          const remaining =
            state.remaining === undefined ? undefined : state.remaining - rows.length;
          const last = rows[rows.length - 1];
          const done = rows.length < limit || remaining === 0 || last === undefined;
          const next: Option.Option<PageState> = done
            ? Option.none()
            : Option.some({ after: keys.map((_, i) => last[keyAlias(i)]), remaining });
          return [decoded, next] as const;
        }),
    );
  };
  if (s.limit === 0) return Stream.empty;
  return Stream.paginate<PageState, unknown, QueryError>(
    { after: undefined, remaining: s.limit },
    page,
  );
};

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

// Set operations
// ---------------------------------------------------------------------------

export type SetOperator =
  | "UNION"
  | "UNION ALL"
  | "INTERSECT"
  | "INTERSECT ALL"
  | "EXCEPT"
  | "EXCEPT ALL";

/** A query that can stand in a set operation. */
export type AnySetOperand =
  | SelectQuery<any, any, any, any, any, any, any>
  | CompoundQuery<any, any, any, any>;

type OperandRow<Q> = Q extends Subquery<infer R, any> ? R : never;
/** The dialects of a select's tables (see `Table.Dialects`); a compound query's are not tracked. */
type OperandDialects<Q> =
  Q extends SelectQuery<any, infer TM, any, any, any, any, any> ? TablesDialects<TM> : never;
type OperandOuter<Q> = Q extends Subquery<any, infer O> ? O : never;
/** Whether a set operand is bound to a client: a compound is bound only if all its operands are. */
type OperandBound<Q> = Q extends { readonly _Bound: (_: never) => infer B extends boolean }
  ? B
  : true;
type BothBound<B extends boolean, Q> = B extends true ? OperandBound<Q> : false;

/** Fails to type check unless `Other` has the same fields as `Row`, each assignable to `Row`'s. */
export type SameShape<Row, Other> = [keyof Row] extends [keyof Other]
  ? [keyof Other] extends [keyof Row]
    ? [Other] extends [Row]
      ? unknown
      : "Both queries must select the same fields: a field's type differs"
    : "Both queries must select the same fields"
  : "Both queries must select the same fields";

type Operand =
  | { readonly _tag: "Select"; readonly state: SelectState }
  | { readonly _tag: "Compound"; readonly state: CompoundState };

interface CompoundState {
  readonly conn: Connection;
  /** The output columns, in order: the first query's fields. */
  readonly keys: ReadonlyArray<string>;
  readonly plan: Plan;
  readonly first: Operand;
  readonly parts: ReadonlyArray<{ readonly op: SetOperator; readonly operand: Operand }>;
  readonly orderBy: ReadonlyArray<{ readonly key: string; readonly direction: "ASC" | "DESC" }>;
  readonly limit: number | undefined;
  readonly offset: number | undefined;
}

/** A select's flat selection, planned with its fields in `keys` order (SQL matches columns by position). */
const planOrdered = (s: SelectState, keys: ReadonlyArray<string>): Plan => {
  const selection = s.selection;
  if (!selection || !isFlatSelection(selection)) {
    throw new Error("A set operation needs flat selections: select({ a: t.a, ... })");
  }
  const own = Object.keys(selection);
  if (own.length !== keys.length || own.some((k) => !keys.includes(k))) {
    throw new Error(
      `A set operation's queries must select the same fields: ${keys.join(", ")} / ${own.join(", ")}`,
    );
  }
  const ordered: Selection = {};
  for (const k of keys) ordered[k] = selection[k]!;
  return planSelection(ordered, outerJoined(s), (path) => path.join("."));
};

const operandOf = (q: AnySetOperand): Operand =>
  q instanceof CompoundQuery
    ? { _tag: "Compound", state: q["state"] }
    : { _tag: "Select", state: (q as AnySelect)["state"] };

const operandKeys = (o: Operand): ReadonlyArray<string> =>
  o._tag === "Compound" ? o.state.keys : Object.keys(o.state.selection ?? {});

const renderOperand = (c: Compiler, o: Operand, keys: ReadonlyArray<string>, i: number): string => {
  const columns = () => keys.map((k) => c.quote(k)).join(", ");
  if (o._tag === "Compound")
    return `SELECT ${columns()} FROM (${renderCompound(c, o.state)}) AS ${c.quote(`_s${i}`)}`;
  const s = o.state;
  const sql = renderSelect(c, s, planOrdered(s, keys));
  // Neither dialect lets ORDER BY / LIMIT inside an operand without a subquery (SQLite at all).
  return s.orderBy.length || s.limit !== undefined || s.offset !== undefined || s.lock
    ? `SELECT ${columns()} FROM (${sql}) AS ${c.quote(`_s${i}`)}`
    : sql;
};

const renderCompound = (c: Compiler, s: CompoundState): string => {
  let sql = renderOperand(c, s.first, s.keys, 0);
  s.parts.forEach((p, i) => {
    if (p.op.endsWith(" ALL") && p.op !== "UNION ALL") postgresOnly(c, `${p.op} operations`);
    sql += ` ${p.op} ${renderOperand(c, p.operand, s.keys, i + 1)}`;
  });
  if (s.orderBy.length)
    sql += ` ORDER BY ${s.orderBy.map((o) => `${c.quote(o.key)} ${o.direction}`).join(", ")}`;
  if (s.limit !== undefined || s.offset !== undefined) {
    sql += ` LIMIT ${s.limit === undefined ? c.dialect.noLimit : c.node(param(s.limit, Schema.Number))}`;
    if (s.offset !== undefined) sql += ` OFFSET ${c.node(param(s.offset, Schema.Number))}`;
  }
  return sql;
};

const operandSources = (o: Operand): ReadonlyArray<string> =>
  o._tag === "Select" ? sourcesOf(o.state) : compoundSources(o.state);

const compoundSources = (s: CompoundState): ReadonlyArray<string> => [
  ...new Set([s.first, ...s.parts.map((p) => p.operand)].flatMap(operandSources)),
];

/** The tables a compound query reads, views resolved, for read-your-writes. */
const compoundKeys = (s: CompoundState): ReadonlyArray<string> => [
  ...new Set(
    [s.first, ...s.parts.map((p) => p.operand)].flatMap((o) =>
      o._tag === "Select" ? keysOf(o.state) : compoundKeys(o.state),
    ),
  ),
];

const compoundNode = (s: CompoundState): SubqueryNode => ({
  _tag: "Subquery",
  render: (c) => renderCompound(c, s),
  sources: compoundSources(s),
});

const compoundStart = (first: Operand, conn: Connection): CompoundState => {
  const keys = operandKeys(first);
  return {
    conn,
    keys,
    plan: first._tag === "Compound" ? first.state.plan : planOrdered(first.state, keys),
    first,
    parts: [],
    orderBy: [],
    limit: undefined,
    offset: undefined,
  };
};

/** Combine `left` with `right`, left-associatively whatever the operators' SQL precedence. */
const combine = (
  left: Operand,
  op: SetOperator,
  right: AnySetOperand,
): CompoundQuery<any, any, any, any> => {
  const conn = left.state.conn;
  let base: CompoundState;
  if (left._tag === "Select") base = compoundStart(left, conn);
  else {
    const s = left.state;
    // INTERSECT binds tighter than UNION and EXCEPT, and ORDER BY / LIMIT apply to the whole.
    const wrap =
      s.orderBy.length > 0 ||
      s.limit !== undefined ||
      s.offset !== undefined ||
      (op.startsWith("INTERSECT") && s.parts.some((p) => !p.op.startsWith("INTERSECT")));
    base = wrap ? compoundStart(left, conn) : s;
  }
  const operand = operandOf(right);
  if (operand._tag === "Select") planOrdered(operand.state, base.keys);
  return new CompoundQuery({ ...base, parts: [...base.parts, { op, operand }] });
};

/**
 * Methods shared by selects and compound queries. Each combines this query
 * with `other`, which must select the same fields (types may only narrow).
 */
interface SetOperations<
  Row,
  Outer extends string,
  A extends string = AnyMarker,
  Bound extends boolean = true,
> {
  /** `UNION`: rows of either query, without duplicates. */
  readonly union: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `UNION ALL`: rows of either query, duplicates kept. */
  readonly unionAll: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `INTERSECT`: rows in both. */
  readonly intersect: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `INTERSECT ALL` (Postgres). */
  readonly intersectAll: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q> | PostgresOnlyClause<Extract<A, OperandAllowed<Q>>>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `EXCEPT`: rows of this query that `other` does not return. */
  readonly except: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
  /** `EXCEPT ALL` (Postgres). */
  readonly exceptAll: <Q extends AnySetOperand>(
    other: Q & SameShape<Row, OperandRow<Q>>,
  ) => CompoundQuery<
    Row,
    Outer | OperandOuter<Q> | PostgresOnlyClause<Extract<A, OperandAllowed<Q>>>,
    Extract<A, OperandAllowed<Q>>,
    BothBound<Bound, Q>
  >;
}

/** Every dialect-only marker: what a query of unknown dialect accepts. */
type AnyMarker = DialectTypes.PostgresOnly | DialectTypes.SqliteOnly;

/** The dialect-only markers a set operand's dialect accepts. */
type OperandAllowed<Q> = Q extends { readonly _Allowed: (_: never) => infer A extends string }
  ? A
  : AnyMarker;

/**
 * Nothing when the markers `A` accept Postgres-only syntax, otherwise the
 * Postgres-only marker, which the query then requires and cannot be given:
 * running it fails to type check with `TableNotInQuery<"(Postgres only)">`.
 */
type PostgresOnlyClause<A extends string> = DialectTypes.PostgresOnly extends A
  ? never
  : DialectTypes.PostgresOnly;

const setOperations = (self: () => Operand): SetOperations<any, any, any, any> => ({
  union: (other) => combine(self(), "UNION", other),
  unionAll: (other) => combine(self(), "UNION ALL", other),
  intersect: (other) => combine(self(), "INTERSECT", other),
  intersectAll: (other) => combine(self(), "INTERSECT ALL", other),
  except: (other) => combine(self(), "EXCEPT", other),
  exceptAll: (other) => combine(self(), "EXCEPT ALL", other),
});

/** What `Query.values` takes for a column: a column builder (its codec and SQL type). */
export interface ValuesColumn<out T> {
  readonly schema: Schema.Codec<T, any, never, never>;
  readonly config: { readonly sqlType: string; readonly notNull: boolean };
  readonly _NotNull: boolean;
}

/** A column builder's value: NULL-able unless it is NOT NULL. */
type ValuesColumnValue<C> = C extends {
  readonly schema: Schema.Codec<infer T, any, never, never>;
  readonly _NotNull: infer NN;
}
  ? NN extends true
    ? T
    : T | null
  : never;

type ValuesRow<C extends Record<string, ValuesColumn<any>>> = {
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
export const values = <const A extends string, const C extends Record<string, ValuesColumn<any>>>(
  alias: A,
  columns: C,
  rows: ReadonlyArray<ValuesRow<C>>,
): Derived<A, ValuesRow<C>, never, DialectTypes.DialectsOf<C[keyof C]["schema"]>> => {
  const keys = Object.keys(columns);
  if (keys.length === 0) throw new Error(`Query.values("${alias}") needs a column`);
  const codec = (k: string): AnyCodec => {
    const col = columns[k]!;
    return col.config.notNull ? col.schema : Schema.NullOr(col.schema);
  };
  if (rows.length === 0) throw new Error(`Query.values("${alias}") needs a row`);
  const list = (cast: boolean): Node => {
    const parts: Array<Node | string> = ["VALUES "];
    rows.forEach((row, r) => {
      parts.push(r ? ", (" : "(");
      keys.forEach((k, i) => {
        const col = columns[k]!;
        const value = param((row as Record<string, unknown>)[k], codec(k));
        parts.push(
          ...(i ? [", "] : []),
          ...(cast ? ["CAST(", value, ` AS ${col.config.sqlType})`] : [value]),
        );
      });
      parts.push(")");
    });
    return raw(...parts);
  };
  const names = keys.map((k) => identifier(k));
  const commaNames = names.flatMap((n, i) => (i ? [", ", n] : [n]));
  // SQLite names a VALUES list's columns column1, column2... and can't rename
  // them in its alias: select them under the keys.
  const sqliteBody = raw(
    "SELECT ",
    ...names.flatMap((n, i) => [...(i ? [", "] : []), `column${i + 1} AS `, n]),
    " FROM (",
    list(false),
    ")",
  );
  const source = variant({
    postgres: raw("(", list(true), ") AS ", identifier(alias), "(", ...commaNames, ")"),
    sqlite: raw("(", sqliteBody, ") AS ", identifier(alias)),
  });
  const table = Table.unsafeMakeDerived(alias, Object.fromEntries(keys.map((k) => [k, codec(k)])), {
    sqlName: "",
    source,
  });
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

type Fresh<K extends string, Row> = K extends keyof Row ? `${K} is already a field` : unknown;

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
  ) => S & SameShape<OperandRow<Q>, OperandRow<S>>,
  options?: RecursiveOptions<NoInfer<OperandRow<Q>>, NoInfer<OperandDialects<Q>>, Seq, Mark, Path>,
): Derived<
  A,
  Simplify<
    OperandRow<Q> & { readonly [K in Seq]: SearchOrder } & { readonly [K in Mark]: boolean } & {
      readonly [K in Path]: CyclePath;
    }
  >,
  OperandOuter<Q> | Exclude<OperandOuter<S>, A>,
  OperandDialects<Q> | OperandDialects<S>
> => {
  const first = operandOf(base);
  const start = compoundStart(first, first.state.conn);
  // `self` is the CTE by name: its rows so far.
  const self = Table.unsafeMakeDerived(name, start.plan.fieldSchemas, {
    sqlName: "",
    source: identifier(name),
    reads: operandSources(first),
  });
  const combined = combine(first, options?.distinct ? "UNION" : "UNION ALL", step(self as any));
  const { search, cycle } = (options ?? {}) as {
    search?: { first: "depth" | "breadth"; by: ReadonlyArray<string>; set: string };
    cycle?: { by: ReadonlyArray<string>; set: string; using: string };
  };
  const fields = { ...start.plan.fieldSchemas };
  const columns = (keys: ReadonlyArray<string>) => {
    if (keys.length === 0)
      throw new Error(`Query.recursive("${name}"): SEARCH and CYCLE need columns`);
    return keys.flatMap((k, i) => {
      if (!(k in start.plan.fieldSchemas))
        throw new Error(`Query.recursive("${name}"): ${k} is not one of its fields`);
      return i === 0 ? [identifier(k)] : [", ", identifier(k)];
    });
  };
  const fresh = (k: string) => {
    if (k in fields) throw new Error(`Query.recursive("${name}"): ${k} is already a field`);
    return identifier(k);
  };
  const parts: Array<Node | string> = [];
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
    cte: { body: compoundNode(combined["state"]), recursive: true, clauses },
    reads: compoundSources(combined["state"]),
  });
  return table as any;
};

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

  private ops = setOperations(() => ({ _tag: "Compound", state: this.state }));
  union: SetOperations<Row, Outer, A, Bound>["union"] = this.ops.union as any;
  unionAll: SetOperations<Row, Outer, A, Bound>["unionAll"] = this.ops.unionAll as any;
  intersect: SetOperations<Row, Outer, A, Bound>["intersect"] = this.ops.intersect as any;
  intersectAll: SetOperations<Row, Outer, A, Bound>["intersectAll"] = this.ops.intersectAll as any;
  except: SetOperations<Row, Outer, A, Bound>["except"] = this.ops.except as any;
  exceptAll: SetOperations<Row, Outer, A, Bound>["exceptAll"] = this.ops.exceptAll as any;

  orderBy(...terms: ReadonlyArray<CompoundOrder<Row>>): CompoundQuery<Row, Outer, A, Bound> {
    const order = terms.map((t) =>
      typeof t === "string"
        ? { key: t, direction: "ASC" as const }
        : { key: t[0], direction: t[1] === "desc" ? ("DESC" as const) : ("ASC" as const) },
    );
    return new CompoundQuery({ ...this.state, orderBy: [...this.state.orderBy, ...order] });
  }

  limit(n: number): CompoundQuery<Row, Outer, A, Bound> {
    return new CompoundQuery({ ...this.state, limit: n });
  }

  offset(n: number): CompoundQuery<Row, Outer, A, Bound> {
    return new CompoundQuery({ ...this.state, offset: n });
  }

  /** The combined rows as a source for FROM or a join, under `alias`. */
  as<const A extends string>(alias: A, options?: CteOptions): Derived<A, Row, Outer> {
    const body = compoundNode(this.state);
    const source = raw("(", body, ") AS ", identifier(alias));
    const table = Table.unsafeMakeDerived(alias, this.state.plan.fieldSchemas, {
      sqlName: "",
      source,
      cte: { body, recursive: false, materialized: options?.materialized },
      reads: compoundSources(this.state),
    });
    return table as any;
  }

  /** @internal */
  [EmbedId](): Embedded {
    const { plan, keys } = this.state;
    return {
      kind: "select",
      sql: (dialect) => {
        const c = new Compiler(dialect);
        return inlineSql(c.done(renderCompound(c, this.state)), dialect);
      },
      fields: keys.map((k) => [k, plan.fieldSchemas[k] ?? Schema.Unknown] as const),
      sources: compoundSources(this.state),
    };
  }

  /** @internal */
  get [SubqueryTypeId](): Subquery<Row, Outer>[SubqueryTypeId] {
    return {
      node: compoundNode(this.state),
      columns: Object.values(this.state.plan.fieldSchemas),
    } as any;
  }

  asEffect(): Effect.Effect<
    ReadonlyArray<Row>,
    QueryError,
    [Outer] extends [never] ? never : TableNotInQuery<Outer>
  > {
    const { plan } = this.state;
    return executeDecoded(
      this.state.conn,
      { operation: "SELECT" },
      (dialect) => {
        const c = new Compiler(dialect);
        return c.done(renderCompound(c, this.state));
      },
      plan.prepare,
      plan.schema,
      read(compoundKeys(this.state)),
    ) as any;
  }

  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    const c = new Compiler(dialect);
    return preview(c.done(renderCompound(c, this.state)));
  }
}

const setFunction =
  (op: "union" | "unionAll" | "intersect" | "intersectAll" | "except" | "exceptAll") =>
  <Q extends AnySetOperand, Rest extends ReadonlyArray<AnySetOperand>>(
    first: Q,
    ...rest: Rest & { readonly [K in keyof Rest]: SameShape<OperandRow<Q>, OperandRow<Rest[K]>> }
  ): CompoundQuery<
    OperandRow<Q>,
    OperandOuter<Q> | OperandOuter<Rest[number]>,
    AnyMarker,
    BothBound<OperandBound<Q>, Rest[number]>
  > => {
    if (rest.length === 0) throw new Error(`${op} needs at least two queries`);
    let acc: any = first;
    for (const q of rest) acc = acc[op](q);
    return acc;
  };

/** `union(a, b, ...)`: the same as `a.union(b).union(...)`. */
export const union = setFunction("union");
export const unionAll = setFunction("unionAll");
export const intersect = setFunction("intersect");
export const intersectAll = setFunction("intersectAll");
export const except = setFunction("except");
export const exceptAll = setFunction("exceptAll");

export interface ViewDefinition {
  readonly sql: (dialect: Dialect) => string;
  readonly columns: Record<string, AnyCodec>;
  /** SQL names of the tables (and views) the query reads. */
  readonly sources: ReadonlyArray<string>;
  /** The tables whose writes change the view's rows (through views it reads, too). */
  readonly keys: ReadonlyArray<string>;
}

/** A source to select from: a table or a view, which belongs to one of the client's databases. */
type FromTarget<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [
  LateralDeps<T>,
] extends [never]
  ? FromTable<T, Dbs>
  : "A correlated subquery cannot be selected from: join it laterally.";
type FromTable<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [Dbs] extends [never]
  ? unknown
  : [Table.SqlName<T>] extends [never]
    ? unknown
    : Database.Routable<T, Dbs>;
/** The tables a query may join: those of the database that declares its FROM table. */
/** Builders over no database (`Query.unbound`, view definitions) build unbound queries. */
type IsBound<Dbs> = [Dbs] extends [never] ? false : true;

type QueryTables<T extends Table.AnyTable, Dbs extends Database.AnyDatabase> = [Dbs] extends [never]
  ? string
  : [Table.SqlName<T>] extends [never]
    ? string
    : Database.TableNames<Database.Owning<T, Dbs>>;

export class SelectBuilder<
  Sel extends Selection | undefined,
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
      selection: this.selection,
      from: table,
      joins: [],
      where: [],
      groupBy: [],
      having: [],
      orderBy: [],
      limit: undefined,
      offset: undefined,
      distinct: this.distinct,
      primary: false,
      lock: undefined,
      ctes: this.ctes,
    });
  }
}

// ---------------------------------------------------------------------------
// INSERT
// ---------------------------------------------------------------------------

type ColumnsOf<T extends Table.AnyTable> = Table.Columns<T>;
type ReturningSelection<T extends Table.AnyTable> = Record<string, Expr<any, Table.Scope<T>>>;

/**
 * SQLite's conflict resolution for one statement (`INSERT OR REPLACE`,
 * `UPDATE OR IGNORE`...): what to do when a row breaks a UNIQUE, NOT NULL,
 * CHECK or PRIMARY KEY constraint.
 */
export type SqliteConflictAction = "abort" | "fail" | "ignore" | "replace" | "rollback";

type SqliteOnlyWrite<T extends Table.AnyTable, What extends string> =
  "sqlite" extends Table.Dialects<T>
    ? "postgres" extends Table.Dialects<T>
      ? { readonly [K in `${What} is SQLite only`]: never }
      : unknown
    : { readonly [K in `${What} is SQLite only`]: never };

/** `ON CONFLICT ON CONSTRAINT name` (Postgres): a constraint, by name, as an upsert's target. */
export interface ConstraintTarget {
  readonly constraint: string;
}

/** What an upsert's `target` takes: columns, or (Postgres) a constraint's name. */
type UpsertTarget<T extends Table.AnyTable> =
  | ColumnOf<T>
  | ReadonlyArray<ColumnOf<T>>
  | ("postgres" extends Table.Dialects<T>
      ? "sqlite" extends Table.Dialects<T>
        ? never
        : ConstraintTarget
      : never);

const sqliteOr = (c: Compiler, or: SqliteConflictAction | undefined, what: string) => {
  if (or === undefined) return "";
  if (c.dialect.name !== "sqlite") throw new Error(`${what} is not supported on ${c.dialect.name}`);
  return ` OR ${or.toUpperCase()}`;
};

interface ConflictTarget {
  readonly target: ReadonlyArray<string>;
  /** `ON CONFLICT ON CONSTRAINT name` (Postgres), instead of `target`. */
  readonly constraint?: string | undefined;
  /** The predicate of a partial unique index the target matches. */
  readonly targetWhere: Node | undefined;
}

type OnConflict =
  | ({ readonly _tag: "Nothing" } & ConflictTarget)
  | ({
      readonly _tag: "Update";
      readonly set: Record<string, unknown>;
      readonly setWhere: Node | undefined;
    } & ConflictTarget);

interface InsertState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  /** `INSERT ... SELECT`: the query whose rows are inserted, instead of `rows`. */
  readonly select?: SelectState | undefined;
  readonly onConflict: OnConflict | undefined;
  /** `INSERT OR ...` (SQLite). */
  readonly or?: SqliteConflictAction | undefined;
}

const insertInto = (c: Compiler, s: InsertState) =>
  `INSERT${sqliteOr(c, s.or, "INSERT OR ...")} INTO ${quoteTable(c, s.table)}`;

const hasAppDefault = (col: Table.AnyColumn): boolean =>
  col.config.defaultFn !== undefined || col.config.defaultEffect !== undefined;

/**
 * `row` with the table's application-side defaults filled in, run in the
 * caller's fiber when the statement runs: `defaultFn`s and `defaultEffect`s.
 */
const withDefaults = (
  table: Table.AnyTable,
  row: Record<string, unknown>,
): Effect.Effect<Record<string, unknown>> => {
  const missing = Object.values(Table.meta(table).columns).filter(
    (col) => row[col.key] === undefined && hasAppDefault(col),
  );
  if (missing.length === 0) return Effect.succeed(row);
  return Effect.map(
    Effect.forEach(missing, (col) =>
      col.config.defaultEffect !== undefined
        ? col.config.defaultEffect
        : Effect.sync(col.config.defaultFn!),
    ),
    (values) => {
      const out: Record<string, unknown> = { ...row };
      missing.forEach((col, i) => (out[col.key] = values[i]));
      return out;
    },
  );
};

/**
 * `row` with its `defaultFn`s filled in, for a statement rendered outside
 * an effect (`toSQL()`, a function body). Effectful defaults are left out.
 */
const withSyncDefaults = (
  table: Table.AnyTable,
  row: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...row };
  for (const col of Object.values(Table.meta(table).columns)) {
    if (out[col.key] === undefined && col.config.defaultFn) out[col.key] = col.config.defaultFn();
  }
  return out;
};

/** The insert with every row's application-side defaults run. */
const resolveInsert = (s: InsertState): Effect.Effect<InsertState> =>
  s.select || s.rows.length === 0
    ? Effect.succeed(s)
    : Effect.map(
        Effect.forEach(s.rows, (row) => withDefaults(s.table, row)),
        (rows) => ({ ...s, rows }),
      );

/**
 * The query of `insert(table).select(query)`, its fields keyed by the
 * table's columns: an explicit flat selection, or a lone table's columns.
 * Fields are rendered with `node`, not `selectNode` (a `jsonb` value goes
 * into a `jsonb` column as is, not as text).
 */
const insertSelection = (s: SelectState): Record<string, AnyExpr> => {
  const selection: Selection =
    s.selection ??
    (s.joins.length === 0 ? (Table.meta(s.from).columns as unknown as Selection) : {});
  if (Object.keys(selection).length === 0 || !isFlatSelection(selection))
    throw new Error("insert(...).select(query) needs a flat selection: select({ a: t.a, ... })");
  return Object.fromEntries(
    Object.entries(selection).map(([k, e]) => [k, { ...(e as AnyExpr), selectNode: undefined }]),
  );
};

const renderInsertSelect = (c: Compiler, s: InsertState, select: SelectState): string => {
  const m = Table.meta(s.table);
  const selection = insertSelection(select);
  const columns = Object.keys(selection).map((key) => {
    const col = m.columns[key];
    if (!col) throw new Error(`${key} is not a column of ${m.sqlName}`);
    return col;
  });
  for (const col of Object.values(m.columns))
    if (hasAppDefault(col) && !(col.key in selection))
      throw new Error(
        `insert(${m.sqlName}).select(...) can't run ${col.key}'s ${col.config.defaultEffect ? "defaultEffect" : "defaultFn"} in the database: select a value for it`,
      );
  // SQLite parses `SELECT ... FROM t ON CONFLICT` as a join unless the
  // SELECT has a WHERE: add `WHERE true`, as its docs advise.
  const where =
    s.onConflict && c.dialect.name === "sqlite" && select.where.length === 0
      ? [raw("true")]
      : select.where;
  const state: SelectState = { ...select, selection, where };
  const plan = planSelection(selection, outerJoined(state));
  // The query's WITH goes before INSERT: Postgres allows a data-modifying
  // CTE only at the top level.
  return `${renderWith(c, state)}${insertInto(c, s)} (${columns.map((col) => c.quote(col.name)).join(", ")}) ${renderSelect(c, state, plan)}`;
};

/**
 * Render `SET a = ?, b = expr` for update and upsert. Upserts qualify the
 * column references in expressions: in `ON CONFLICT DO UPDATE` Postgres has
 * both the target row and `excluded` in scope, so a bare name is ambiguous.
 */
const renderSet = (
  c: Compiler,
  table: Table.AnyTable,
  values: Record<string, unknown>,
  qualify = false,
) => {
  const cols = Table.meta(table).columns;
  const parts: Array<string> = [];
  for (const [key, value] of Object.entries(values)) {
    const col = cols[key];
    if (!col || value === undefined) continue;
    const rhs = isExpr(value) ? value.node : bindTo(col, value);
    parts.push(`${c.quote(col.name)} = ${c.node(rhs, qualify)}`);
  }
  if (parts.length === 0) throw new Error(`Empty SET for table ${Table.meta(table).sqlName}`);
  return parts.join(", ");
};

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
const renderInsert = (c: Compiler, s: InsertState, returning: Plan | undefined): string => {
  let sql = s.select ? renderInsertSelect(c, s, s.select) : insertValues(c, s);
  if (s.onConflict) {
    const oc = s.onConflict;
    let target = oc.target.length ? ` (${oc.target.map((t) => c.quote(t)).join(", ")})` : "";
    if (oc.constraint !== undefined) {
      postgresOnly(c, "ON CONFLICT ON CONSTRAINT targets");
      target = ` ON CONSTRAINT ${c.quote(oc.constraint)}`;
    }
    if (oc.targetWhere) target += ` WHERE ${c.node(oc.targetWhere, false)}`;
    sql +=
      oc._tag === "Nothing"
        ? ` ON CONFLICT${target} DO NOTHING`
        : ` ON CONFLICT${target} DO UPDATE SET ${renderSet(c, s.table, oc.set, true)}${oc.setWhere ? ` WHERE ${c.node(oc.setWhere)}` : ""}`;
  }
  if (returning) sql += ` RETURNING ${renderFields(c, returning, false)}`;
  return sql;
};

const compileInsert =
  (s: InsertState, returning: Plan | undefined) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect);
    return c.done(renderInsert(c, s, returning));
  };

/** `INSERT INTO t (...) VALUES (...), ...` (or `DEFAULT VALUES`). */
const insertValues = (c: Compiler, s: InsertState): string => {
  const dialect = c.dialect;
  const m = Table.meta(s.table);
  // Apply application-side defaults first (when the statement runs, the
  // rows already hold them), then pick every column some row provides.
  const rows = s.rows.map((row) => withSyncDefaults(s.table, row));
  const columns = Object.values(m.columns).filter((col) =>
    rows.some((r) => r[col.key] !== undefined),
  );
  // A row that omits a column another row provides gets that column's default.
  // SQLite has no `DEFAULT` keyword inside VALUES, so defaults are inlined there
  // (an omitted INTEGER PRIMARY KEY given NULL is still assigned a rowid).
  const fill = (col: Table.AnyColumn): string => {
    if (dialect.defaultInValues) return "DEFAULT";
    if (col.config.defaultValue) return c.node(param(col.config.defaultValue.value, col.schema));
    if (col.config.defaultSql) return col.config.defaultSql;
    return "NULL";
  };
  const values = rows.map(
    (row) =>
      `(${columns
        .map((col) => {
          const v = row[col.key];
          return v === undefined ? fill(col) : c.node(isExpr(v) ? v.node : param(v, col.schema));
        })
        .join(", ")})`,
  );
  return columns.length === 0
    ? `${insertInto(c, s)} DEFAULT VALUES`
    : `${insertInto(c, s)} (${columns.map((col) => c.quote(col.name)).join(", ")}) VALUES ${values.join(", ")}`;
};

type ColumnOf<T extends Table.AnyTable> = ColumnsOf<T>[keyof ColumnsOf<T>];

const insertSources = (s: InsertState) =>
  writeSources(s.table, [
    ...(s.select
      ? [subqueryNode(s.select, planSelection(insertSelection(s.select), new Set()))]
      : []),
    ...s.rows.flatMap(valueNodes),
    ...(s.onConflict?._tag === "Update" ? valueNodes(s.onConflict.set) : []),
    ...(s.onConflict?._tag === "Update" && s.onConflict.setWhere ? [s.onConflict.setWhere] : []),
  ]);

export class InsertQuery<
  T extends Table.AnyTable,
  /** `false` for a statement from `Query.unbound`, which has no database to run on. */
  B extends boolean = true,
> extends Effectable.Class<void, SqlError | EncodeError | ConstraintViolation, Unbound<B>> {
  constructor(private readonly state: InsertState) {
    super();
  }

  /**
   * `INSERT OR REPLACE`, `INSERT OR IGNORE`... (SQLite): how a row that breaks
   * a constraint is handled. `"replace"` deletes the rows it conflicts with
   * first (SQLite's `REPLACE INTO`); `"ignore"` skips it.
   */
  or(
    this: InsertQuery<T, B> & SqliteOnlyWrite<T, "INSERT OR ...">,
    action: SqliteConflictAction,
  ): InsertQuery<T, B> {
    return new InsertQuery({ ...this.state, or: action });
  }

  /**
   * `ON CONFLICT DO NOTHING`. `where` is the predicate of the partial unique
   * index `target` names (Drizzle's `where`; `targetWhere` in `onConflictDoUpdate`).
   */
  onConflictDoNothing(options?: {
    readonly target?: UpsertTarget<T>;
    readonly where?: Predicate<Table.Scope<T>>;
  }): InsertQuery<T, B> {
    return new InsertQuery({
      ...this.state,
      onConflict: {
        _tag: "Nothing",
        ...conflictTarget(options?.target),
        targetWhere: options?.where?.node,
      },
    });
  }

  /**
   * Upsert. Use `excluded(column)` to refer to the row that failed to insert.
   * `target` is the columns of a unique index or, on Postgres, a constraint
   * by name: `{ constraint: "users_email_key" }`.
   *
   * - `targetWhere`: the predicate of the partial unique index `target` names.
   * - `setWhere`: update only the conflicting rows it holds for, e.g. only
   *   when the incoming row is newer: `gt(excluded(t.updatedAt), t.updatedAt)`.
   *   The others are left as they are (and are not returned).
   */
  onConflictDoUpdate(options: {
    readonly target: UpsertTarget<T>;
    readonly targetWhere?: Predicate<Table.Scope<T>>;
    readonly set: Table.Update<T>;
    readonly setWhere?: Predicate<Table.Scope<T>>;
  }): InsertQuery<T, B> {
    return new InsertQuery({
      ...this.state,
      onConflict: {
        _tag: "Update",
        ...conflictTarget(options.target),
        targetWhere: options.targetWhere?.node,
        set: options.set,
        setWhere: options.setWhere?.node,
      },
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
      mutationTarget("INSERT", this.state.table),
      (plan) => (c) => renderInsert(c, this.state, plan),
      returningPlan(this.state.table, selection),
      returningKeys(this.state.table, insertKeys(this.state), selection),
      writeOf(this.state.table),
      insertSources(this.state),
      Effect.map(resolveInsert(this.state), (s) => (plan) => (c) => renderInsert(c, s, plan)),
    );
  }

  /** @internal */
  [EmbedId](): Embedded {
    return {
      kind: "insert",
      sql: (dialect) => inlineSql(compileInsert(this.state, undefined)(dialect), dialect),
      fields: [],
      sources: insertSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return Effect.flatMap(resolveInsert(this.state), (s) =>
      executeRaw(
        s.conn,
        mutationTarget("INSERT", s.table),
        compileInsert(s, undefined),
        writeOf(s.table),
      ).pipe(
        classify(s.conn.dialect, [s.table]),
        Effect.andThen(invalidate(s.conn, insertKeys(s))),
      ),
    );
  }

  /** The SQL, as a preview: `defaultFn`s run, `defaultEffect`s are left out. */
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileInsert(this.state, undefined)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(resolveInsert(this.state), (s) =>
      toFragment(compileInsert(s, undefined)(s.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.map(resolveInsert(this.state), (s) => ({
      conn: s.conn,
      compiled: compileInsert(s, undefined)(s.conn.dialect),
      decode: () => Effect.void,
      keys: insertKeys(s),
      table: s.table,
      writes: Table.meta(s.table).sqlName,
    }));
  }
}

const conflictTarget = (
  target: Table.AnyColumn | ReadonlyArray<Table.AnyColumn> | ConstraintTarget | undefined,
): Pick<ConflictTarget, "target" | "constraint"> =>
  target === undefined
    ? { target: [] }
    : Array.isArray(target)
      ? { target: target.map((t) => t.name) }
      : "constraint" in target && typeof target.constraint === "string"
        ? { target: [], constraint: target.constraint }
        : { target: [(target as Table.AnyColumn).name] };

export class InsertBuilder<T extends Table.AnyTable> {
  constructor(
    private readonly conn: Connection,
    private readonly table: T,
  ) {}
  values(rows: Table.Insert<T> | ReadonlyArray<Table.Insert<T>>): InsertQuery<T> {
    const list = (Array.isArray(rows) ? rows : [rows]) as ReadonlyArray<Record<string, unknown>>;
    return new InsertQuery({
      conn: this.conn,
      table: this.table,
      rows: list,
      onConflict: undefined,
    });
  }
  /**
   * `INSERT INTO t (...) SELECT ...`: insert the rows of a select, whose
   * fields are named and typed like the table's columns (required ones
   * included). A select of a lone table's whole rows works too.
   *
   *     db.insert(archive).select(
   *       db.select({ id: posts.id, title: posts.title }).from(posts).where(lt(posts.at, cutoff)),
   *     )
   */
  select<R extends Table.Insert<T>>(query: InsertSource<R> & ExactInsert<R, T>): InsertQuery<T> {
    return new InsertQuery({
      conn: this.conn,
      table: this.table,
      rows: [],
      select: query[InsertSourceId]().state,
      onConflict: undefined,
    });
  }
}

/**
 * A select query `insert(table).select(...)` accepts: uncorrelated, with
 * every table it reads in FROM, and its rows of type `R`.
 */
export interface InsertSource<out R> extends Subquery<R, never> {
  readonly [InsertSourceId]: () => { readonly state: SelectState };
}

/** Rejects fields that are not columns of the table. */
type ExactInsert<R, T extends Table.AnyTable> = [Exclude<keyof R, keyof Table.Insert<T>>] extends [
  never,
]
  ? unknown
  : { readonly "Not a column of the table": Exclude<keyof R, keyof Table.Insert<T>> };

/** In `onConflictDoUpdate`, the value that was proposed for insertion. */
export const excluded = <T, N extends string>(
  column: Table.Column<N, any, any, any> & Expr<T, N>,
): Expr<T, N> => makeExpr(raw(`excluded."${column.name.replace(/"/g, '""')}"`), column.schema);

// ---------------------------------------------------------------------------
// UPDATE
// ---------------------------------------------------------------------------

interface MutationState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly set: Record<string, unknown>;
  /** `undefined` means "every row", which must be asked for explicitly. */
  readonly where: ReadonlyArray<Node>;
  /** `UPDATE ... FROM` / `DELETE ... USING`: the other tables the statement reads. */
  readonly from?: ReadonlyArray<Table.AnyTable> | undefined;
  /** `UPDATE OR ...` (SQLite). */
  readonly or?: SqliteConflictAction | undefined;
}

const mutationSources = (s: MutationState) => [
  ...new Set([
    ...writeSources(s.table, [...s.where, ...valueNodes(s.set)]),
    ...(s.from ?? []).map(Table.qualifiedName),
  ]),
];

/** `FROM a, b` (or `USING a, b`) of an update (or delete), or "". */
const renderMutationFrom = (c: Compiler, keyword: string, s: MutationState): string =>
  s.from?.length ? ` ${keyword} ${s.from.map((t) => renderTable(c, t)).join(", ")}` : "";

/**
 * Postgres puts FROM / USING tables in scope for RETURNING, so a shared name
 * (`id`) is ambiguous unless qualified; SQLite resolves RETURNING against the
 * target table alone.
 */
const qualifyReturning = (c: Compiler, qualify: boolean): boolean =>
  qualify && c.dialect.name === "postgres";

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
const renderUpdate = (c: Compiler, s: MutationState, returning: Plan | undefined): string => {
  // With other tables in scope, column references are qualified.
  const qualify = (s.from?.length ?? 0) > 0;
  let sql = `UPDATE${sqliteOr(c, s.or, "UPDATE OR ...")} ${quoteTable(c, s.table)} SET ${renderSet(c, s.table, s.set, qualify)}`;
  sql += renderMutationFrom(c, "FROM", s);
  if (s.where.length) sql += ` WHERE ${andAll(c, s.where, qualify)}`;
  if (returning) sql += ` RETURNING ${renderFields(c, returning, qualifyReturning(c, qualify))}`;
  return sql;
};

const compileUpdate =
  (s: MutationState, returning: Plan | undefined) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect);
    return c.done(renderUpdate(c, s, returning));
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
    return new UpdateQuery({ ...this.state, where: [...this.state.where, predicate.node] });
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
      (plan) => (c) => renderUpdate(c, this.state, plan),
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
      sql: (dialect) => inlineSql(compileUpdate(this.state, undefined)(dialect), dialect),
      fields: [],
      sources: mutationSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return executeRaw(
      this.state.conn,
      mutationTarget("UPDATE", this.state.table),
      compileUpdate(this.state, undefined),
      writeOf(this.state.table),
    ).pipe(
      classify(this.state.conn.dialect, [this.state.table]),
      Effect.andThen(invalidate(this.state.conn, mutationKeys(this.state))),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileUpdate(this.state, undefined)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return toFragment(compileUpdate(this.state, undefined)(this.state.conn.dialect));
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.succeed({
      conn: this.state.conn,
      compiled: compileUpdate(this.state, undefined)(this.state.conn.dialect),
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
    | Expr<Exclude<Table.Update<T>[K], AnyExpr | undefined>, Table.Scope<T> | S>;
};

/** A table `.from(...)` / `.using(...)` adds: not one already in the statement. */
type NewSource<F extends Table.AnyTable, T extends Table.AnyTable, S extends string> =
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
      where: [predicate.node],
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

// ---------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
const renderDelete = (c: Compiler, s: MutationState, returning: Plan | undefined): string => {
  if (s.from?.length) postgresOnly(c, "DELETE ... USING statements");
  const qualify = (s.from?.length ?? 0) > 0;
  let sql = `DELETE FROM ${quoteTable(c, s.table)}`;
  sql += renderMutationFrom(c, "USING", s);
  if (s.where.length) sql += ` WHERE ${andAll(c, s.where, qualify)}`;
  if (returning) sql += ` RETURNING ${renderFields(c, returning, qualifyReturning(c, qualify))}`;
  return sql;
};

const compileDelete =
  (s: MutationState, returning: Plan | undefined) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect);
    return c.done(renderDelete(c, s, returning));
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
    return new DeleteQuery({ ...this.state, where: [...this.state.where, predicate.node] });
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
      (plan) => (c) => renderDelete(c, this.state, plan),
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
      sql: (dialect) => inlineSql(compileDelete(this.state, undefined)(dialect), dialect),
      fields: [],
      sources: mutationSources(this.state),
    };
  }

  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return executeRaw(
      this.state.conn,
      mutationTarget("DELETE", this.state.table),
      compileDelete(this.state, undefined),
      writeOf(this.state.table),
    ).pipe(
      classify(this.state.conn.dialect, [this.state.table]),
      Effect.andThen(invalidate(this.state.conn, mutationKeys(this.state))),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileDelete(this.state, undefined)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` `` (as a subquery, a CTE, `INSERT ... SELECT`...). The driver
   * numbers its placeholders along with the outer statement's. Effectful,
   * because parameters are encoded with their columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return toFragment(compileDelete(this.state, undefined)(this.state.conn.dialect));
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.succeed({
      conn: this.state.conn,
      compiled: compileDelete(this.state, undefined)(this.state.conn.dialect),
      decode: () => Effect.void,
      keys: mutationKeys(this.state),
      table: this.state.table,
      writes: Table.meta(this.state.table).sqlName,
    });
  }
}

/** `.using(...)` is Postgres syntax: no SQLite table may be in the statement. */
type PostgresUsing<F extends Table.AnyTable, T extends Table.AnyTable> = "postgres" extends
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
      where: [predicate.node],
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

// ---------------------------------------------------------------------------
// MERGE (Postgres 15+)
// ---------------------------------------------------------------------------

/**
 * The marker of `Postgres.mergeAction()`: an expression only a MERGE's
 * `returning` may use.
 */
export type MergeAction = "(merge_action)";

/** MERGE is Postgres syntax: no SQLite or portable table may be in it. */
type PostgresMerge<F extends Table.AnyTable, T extends Table.AnyTable> = "postgres" extends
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
    | Expr<Exclude<Table.Insert<T>[K], AnyExpr | undefined>, S>;
};

type MergeAct =
  | { readonly _tag: "Update"; readonly set: Record<string, unknown> }
  | { readonly _tag: "Insert"; readonly values: Record<string, unknown> }
  | { readonly _tag: "Delete" }
  | { readonly _tag: "Nothing" };

interface MergeClause {
  readonly when: "MATCHED" | "NOT MATCHED" | "NOT MATCHED BY SOURCE";
  readonly and: Node | undefined;
  readonly act: MergeAct;
}

interface MergeState {
  readonly conn: Connection;
  readonly table: Table.AnyTable;
  readonly source: Table.AnyTable;
  readonly on: Node;
  readonly clauses: ReadonlyArray<MergeClause>;
}

/** The merge with its `INSERT` clauses' application-side defaults run. */
const resolveMerge = (s: MergeState): Effect.Effect<MergeState> =>
  Effect.map(
    Effect.forEach(s.clauses, (clause) =>
      clause.act._tag === "Insert"
        ? Effect.map(withDefaults(s.table, clause.act.values), (values): MergeClause => ({
            ...clause,
            act: { _tag: "Insert", values },
          }))
        : Effect.succeed(clause),
    ),
    (clauses) => ({ ...s, clauses }),
  );

/** `INSERT (a, b) VALUES (x, y)`, with application-side defaults applied. */
const renderMergeInsert = (c: Compiler, table: Table.AnyTable, values: Record<string, unknown>) => {
  const m = Table.meta(table);
  const row = withSyncDefaults(table, values);
  const columns = Object.values(m.columns).filter((col) => row[col.key] !== undefined);
  if (columns.length === 0) return "INSERT DEFAULT VALUES";
  const exprs = columns.map((col) => {
    const v = row[col.key];
    return c.node(isExpr(v) ? v.node : bindTo(col, v), true);
  });
  return `INSERT (${columns.map((col) => c.quote(col.name)).join(", ")}) VALUES (${exprs.join(", ")})`;
};

const renderMergeAct = (c: Compiler, table: Table.AnyTable, act: MergeAct): string => {
  switch (act._tag) {
    case "Update":
      return `UPDATE SET ${renderSet(c, table, act.set, true)}`;
    case "Insert":
      return renderMergeInsert(c, table, act.values);
    case "Delete":
      return "DELETE";
    case "Nothing":
      return "DO NOTHING";
  }
};

/** The statement's SQL, rendered with `c` (a statement's own, or an outer one's for a CTE). */
const renderMerge = (c: Compiler, s: MergeState, returning: Plan | undefined): string => {
  postgresOnly(c, "MERGE statements");
  let sql = `MERGE INTO ${renderTable(c, s.table)} USING ${renderTable(c, s.source)} ON ${c.node(s.on, true)}`;
  for (const clause of s.clauses) {
    sql += ` WHEN ${clause.when}`;
    if (clause.and) sql += ` AND ${c.node(clause.and, true)}`;
    sql += ` THEN ${renderMergeAct(c, s.table, clause.act)}`;
  }
  if (returning) sql += ` RETURNING ${renderFields(c, returning, true)}`;
  return sql;
};

const compileMerge =
  (s: MergeState, returning: Plan | undefined) =>
  (dialect: Dialect): Compiled => {
    const c = new Compiler(dialect);
    return c.done(renderMerge(c, s, returning));
  };

const mergeSources = (s: MergeState) => [
  ...new Set([
    ...writeSources(s.table, [
      s.on,
      ...s.clauses.flatMap((cl) => [
        ...(cl.and ? [cl.and] : []),
        ...(cl.act._tag === "Update"
          ? valueNodes(cl.act.set)
          : cl.act._tag === "Insert"
            ? valueNodes(cl.act.values)
            : []),
      ]),
    ]),
    ...(Table.meta(s.source).sqlName === "" ? [] : [Table.qualifiedName(s.source)]),
  ]),
];

/** A MERGE changes rows it can't name ahead of time: the whole table. */
const mergeKeys = (s: MergeState): Keys => writeKeys(s.table, undefined);

const addClause = (s: MergeState, clause: MergeClause) =>
  new MergeQuery<any, any>({ ...s, clauses: [...s.clauses, clause] });

/** Not runnable yet: add a `WHEN` clause. */
export class MergeUsing<T extends Table.AnyTable, S extends string> {
  constructor(protected readonly state: MergeState) {}
  /**
   * `WHEN MATCHED [AND condition] THEN ...`: for a target row the source
   * matches. `condition` may read both.
   */
  whenMatched(condition?: Predicate<Table.Scope<T> | S>): MergeMatched<T, S> {
    return new MergeMatched(this.state, "MATCHED", condition?.node);
  }
  /**
   * `WHEN NOT MATCHED [AND condition] THEN ...`: for a source row that
   * matches no target row. `condition` may read only the source.
   */
  whenNotMatched(condition?: Predicate<S>): MergeNotMatched<T, S> {
    return new MergeNotMatched(this.state, condition?.node);
  }
  /**
   * `WHEN NOT MATCHED BY SOURCE [AND condition] THEN ...` (Postgres 17+):
   * for a target row no source row matches. `condition` may read only the
   * target.
   */
  whenNotMatchedBySource(condition?: Predicate<Table.Scope<T>>): MergeMatched<T, S, never> {
    return new MergeMatched(this.state, "NOT MATCHED BY SOURCE", condition?.node);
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
    private readonly and: Node | undefined,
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
    private readonly and: Node | undefined,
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
type MergeReturning<T extends Table.AnyTable> = Record<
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
    return new MergeMatched(this.state, "MATCHED", condition?.node);
  }
  /** Another `WHEN NOT MATCHED` clause, tried after the ones before it. */
  whenNotMatched(condition?: Predicate<S>): MergeNotMatched<T, S> {
    return new MergeNotMatched(this.state, condition?.node);
  }
  /** Another `WHEN NOT MATCHED BY SOURCE` clause (Postgres 17+). */
  whenNotMatchedBySource(condition?: Predicate<Table.Scope<T>>): MergeMatched<T, S, never> {
    return new MergeMatched(this.state, "NOT MATCHED BY SOURCE", condition?.node);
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
  returning(selection?: Record<string, AnyExpr>): ReturningQuery<any, any, any> {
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
      sql: (dialect) => inlineSql(compileMerge(this.state, undefined)(dialect), dialect),
      fields: [],
      sources: mergeSources(this.state),
    };
  }
  asEffect(): Effect.Effect<void, SqlError | EncodeError | ConstraintViolation, never> {
    return Effect.flatMap(resolveMerge(this.state), (s) =>
      executeRaw(
        s.conn,
        mutationTarget("MERGE", s.table),
        compileMerge(s, undefined),
        writeOf(s.table),
      ).pipe(classify(s.conn.dialect, [s.table]), Effect.andThen(invalidate(s.conn, mergeKeys(s)))),
    );
  }
  toSQL(dialect: Dialect = this.state.conn.dialect): SqlPreview {
    return preview(compileMerge(this.state, undefined)(dialect));
  }
  /**
   * The statement as an `effect/sql` fragment, to embed in an `SqlClient`'s
   * `` sql`…` ``. Effectful, because parameters are encoded with their
   * columns' schemas.
   */
  toFragment(): Effect.Effect<Statement.Fragment, EncodeError> {
    return Effect.flatMap(resolveMerge(this.state), (s) =>
      toFragment(compileMerge(s, undefined)(s.conn.dialect)),
    );
  }
  /** @internal One statement of `db.batch`. */
  [BatchStepId](): Effect.Effect<BatchStep<void>> {
    return Effect.map(resolveMerge(this.state), (s) => ({
      conn: s.conn,
      compiled: compileMerge(s, undefined)(s.conn.dialect),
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

/** Exported for type tests. */
export type { DecodeError };

// ---------------------------------------------------------------------------
// Unbound builders, for statements inside definitions
// ---------------------------------------------------------------------------

const unboundConnection: Connection = new Proxy({} as Connection, {
  get: () => {
    throw new Error(
      "This query belongs to a definition (a view, function or trigger) and cannot be run: pass a dialect to toSQL()",
    );
  },
});
const unboundRoute = () => unboundConnection;

/**
 * What an unbound `insert(table).values(...)` accepts: values, or
 * expressions over no table (a function's arguments and variables, a
 * trigger's `NEW` and `OLD`).
 */
export type InsertValues<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Insert<T>]:
    | Table.Insert<T>[K]
    | Expr<Exclude<Table.Insert<T>[K], undefined>, DialectTypes.Allowed<Table.Dialects<T>>>;
};

export interface UnboundInsertBuilder<T extends Table.AnyTable> {
  values(rows: InsertValues<T> | ReadonlyArray<InsertValues<T>>): InsertQuery<T, false>;
}

/**
 * Query builders bound to no database, for statements that become part of
 * a definition rather than run: function and trigger bodies. Their values
 * are inlined as literals when the definition is rendered.
 */
export interface UnboundBuilders {
  select<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  insert<T extends Table.AnyTable>(table: T): UnboundInsertBuilder<T>;
  update<T extends Table.AnyTable>(table: T): UpdateBuilder<T, never, false>;
  deleteFrom<T extends Table.AnyTable>(table: T): DeleteBuilder<T, never, false>;
}

/**
 * `(SELECT count(*) FROM table WHERE ...)`: how many rows of `table` match,
 * as an expression. The condition may read the tables of an enclosing query
 * (a correlated count), which then must have them:
 *
 *     db.select({ name: users.name, posts: countOf(posts, eq(posts.authorId, users.id)) }).from(users)
 *
 * To run a count on its own, `db.count(table, where)`.
 */
export const countOf = <T extends Table.AnyTable, L extends string = never>(
  table: T,
  where?: Expr<boolean | null, L>,
): Expr<number, Exclude<L, Table.Name<T>>> => {
  const q = unbound.select({ n: count() }).from(table as any);
  const query = where === undefined ? q : (q.where as any)(where);
  return makeExpr(scalar(query as any).node, SqlNumber);
};

export const unbound: UnboundBuilders = {
  select: (selection) => new SelectBuilder(unboundRoute, selection, false),
  selectDistinct: (selection) => new SelectBuilder(unboundRoute, selection, true),
  insert: (table) => new InsertBuilder(unboundConnection, table) as any,
  update: (table) => new UpdateBuilder(unboundConnection, table),
  deleteFrom: (table) => new DeleteBuilder(unboundConnection, table),
};
