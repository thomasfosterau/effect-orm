/**
 * Typed SQL expressions.
 *
 * Every expression carries two phantom types:
 *
 * - `T`      the TypeScript type the expression decodes to when selected
 * - `Tables` the union of table names (or aliases) the expression refers to
 *
 * Query builders use `Tables` to reject expressions that reference tables
 * which are not part of the query (see `Query.ts`). Both type parameters are
 * covariant, so `Expr<number, "users">` is assignable to
 * `Expr<number, "users" | "posts">` but not the other way round.
 *
 * At runtime an expression is a small AST (`Node`) plus the Effect `Schema`
 * used to decode it when it appears in a select list.
 */
import { hasProperty } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Statement from "effect/sql/Statement";
import type { Compiler } from "./Dialect.ts";

export const ExprTypeId: unique symbol = Symbol.for("effect-orm/Expr");
export type ExprTypeId = typeof ExprTypeId;

/** A codec with no service requirements. */
export type AnyCodec = Schema.Codec<any, any, never, never>;

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

export interface ColumnNode {
  readonly _tag: "Column";
  readonly table: string;
  readonly name: string;
}

export interface ParamNode {
  readonly _tag: "Param";
  readonly value: unknown;
  /** Encodes `value` into the driver representation before execution. */
  readonly encoder: AnyCodec;
}

export interface RawNode {
  readonly _tag: "Raw";
  readonly parts: ReadonlyArray<string | Node>;
}

/**
 * A node that renders differently per dialect, keyed by `Dialect.name`. Used
 * by portable functions whose SQL differs between databases (e.g. JSON path
 * access: `->` chains on Postgres, `-> '$.a.b'` on SQLite).
 */
export interface VariantNode {
  readonly _tag: "Variant";
  readonly variants: Readonly<Record<string, Node>>;
}

/** An identifier, quoted by the dialect. */
export interface IdentifierNode {
  readonly _tag: "Identifier";
  readonly name: string;
}

/**
 * A nested SELECT, rendered without parentheses into the enclosing
 * statement's compiler (so parameters are numbered in order). `sources` are
 * the SQL names of the tables and views it reads, nested subqueries included.
 */
export interface SubqueryNode {
  readonly _tag: "Subquery";
  readonly render: (c: Compiler) => string;
  readonly sources: ReadonlyArray<string>;
  /** `Reactivity` keys of what it reads: `sources`, with views replaced by their tables. */
  readonly keys?: ReadonlyArray<string>;
}

/**
 * An `effect/sql` fragment (e.g. from `` sql`…` `` of an `SqlClient`, or a
 * builder's `.toFragment()`), spliced into the statement as is: the driver
 * compiles its identifiers, parameters and helpers.
 */
export interface FragmentNode {
  readonly _tag: "Fragment";
  readonly fragment: Statement.Fragment;
}

export type Node =
  | ColumnNode
  | ParamNode
  | RawNode
  | VariantNode
  | IdentifierNode
  | SubqueryNode
  | FragmentNode;

/** One node per dialect name. Compiling for a dialect with no variant throws. */
export const variant = (variants: Readonly<Record<string, Node>>): VariantNode => ({
  _tag: "Variant",
  variants,
});

export const raw = (...parts: ReadonlyArray<string | Node>): RawNode => ({ _tag: "Raw", parts });
export const fragment = (fragment: Statement.Fragment): FragmentNode => ({
  _tag: "Fragment",
  fragment,
});
export const param = (value: unknown, encoder: AnyCodec): ParamNode => ({
  _tag: "Param",
  value,
  encoder,
});

export const identifier = (name: string): IdentifierNode => ({ _tag: "Identifier", name });

/**
 * Every table (or alias) referenced by a node. A subquery is its own scope:
 * the tables it reads are not referenced by the enclosing expression.
 */
export const tablesOf = (node: Node, acc: Set<string> = new Set()): Set<string> => {
  switch (node._tag) {
    case "Column":
      acc.add(node.table);
      break;
    case "Raw":
      for (const p of node.parts) if (typeof p !== "string") tablesOf(p, acc);
      break;
    case "Variant":
      for (const v of Object.values(node.variants)) tablesOf(v, acc);
      break;
  }
  return acc;
};

/** The SQL names of the tables read by the subqueries inside a node. */
export const subquerySources = (node: Node, acc: Set<string> = new Set()): Set<string> => {
  switch (node._tag) {
    case "Subquery":
      for (const s of node.sources) acc.add(s);
      break;
    case "Raw":
      for (const p of node.parts) if (typeof p !== "string") subquerySources(p, acc);
      break;
    case "Variant":
      for (const v of Object.values(node.variants)) subquerySources(v, acc);
      break;
  }
  return acc;
};

// ---------------------------------------------------------------------------
// Expr
// ---------------------------------------------------------------------------

export interface Expr<out T, out Tables extends string = never> {
  readonly [ExprTypeId]: {
    readonly T: (_: never) => T;
    readonly Tables: (_: never) => Tables;
  };
  readonly node: Node;
  /** Schema used to decode this expression when it is selected. */
  readonly schema: AnyCodec;
  /**
   * When `true` (the default) the selected value becomes `T | null` if any of
   * the referenced tables is on the nullable side of an outer join.
   * Aggregates such as `count` set this to `false`.
   */
  readonly propagatesNull: boolean;
  /**
   * How to render the expression in a select list, when that differs from
   * `node` (e.g. Postgres `jsonb` results are selected as `::text`, so every
   * driver returns JSON text for `schema` to parse).
   */
  readonly selectNode?: Node | undefined;
  /**
   * How to bind a plain value compared with this expression. Defaults to a
   * parameter encoded with `schema` (e.g. `jsonb` expressions add a cast).
   */
  readonly bind?: ((value: unknown) => Node) | undefined;
}

export type AnyExpr = Expr<any, string>;

/** Marker for expressions whose nullability does not depend on joins. */
export interface Aggregate<out T, out Tables extends string = never> extends Expr<T, Tables> {
  readonly propagatesNull: false;
}

export type ExprType<E> = E extends Expr<infer T, any> ? T : never;
export type ExprTables<E> = E extends Expr<any, infer Tb> ? Tb : never;

const phantom = {} as Expr<any, any>[ExprTypeId];

export const make = <T, Tables extends string = never>(
  node: Node,
  schema: AnyCodec,
  propagatesNull = true,
): Expr<T, Tables> => ({ [ExprTypeId]: phantom, node, schema, propagatesNull });

export const isExpr = (u: unknown): u is AnyExpr =>
  typeof u === "object" && u !== null && ExprTypeId in u;

// ---------------------------------------------------------------------------
// Result codecs
// ---------------------------------------------------------------------------

/**
 * An int8 the driver returns as a `bigint` (as `@effect/sql-pg` does),
 * decoded as a `number`. Exact up to `Number.MAX_SAFE_INTEGER`.
 */
export const NumberFromBigInt = Schema.BigInt.pipe(
  Schema.decodeTo(
    Schema.Number,
    SchemaTransformation.transform({
      decode: (n: bigint) => Number(n),
      encode: (n: number) => BigInt(n),
    }),
  ),
);

/**
 * A 64-bit integer the driver returns as a number (PGlite int8, SQLite
 * without `SqlClient.SafeIntegers`), decoded as a `bigint`.
 */
export const BigIntFromInt = Schema.Int.pipe(
  Schema.decodeTo(
    Schema.BigInt,
    SchemaTransformation.transform({
      decode: (n: number) => BigInt(n),
      encode: (n: bigint) => Number(n),
    }),
  ),
);

/**
 * A numeric result, however the driver returns it: SQLite and PGlite as a
 * number, `@effect/sql-pg` int8 as a `bigint`, numeric (e.g. `avg`) and
 * node-postgres int8 as a string.
 */
export const SqlNumber: Schema.Codec<number, number | string | bigint, never, never> = Schema.Union(
  [Schema.Number, Schema.NumberFromString, NumberFromBigInt],
);

/**
 * `schema`, whose encoded side is a number (e.g. `Schema.Int`,
 * `Schema.BooleanFromBit`, `Schema.DateTimeUtcFromMillis`), also read from a
 * `bigint`: what `@effect/sql-pg` returns for int8, and what
 * `@effect/sql-sqlite-node` returns for every integer under
 * `SqlClient.SafeIntegers`. Exact up to `Number.MAX_SAFE_INTEGER`. Encodes
 * to a number.
 */
export const orBigInt = <S extends Schema.Codec<any, number, never, never>>(
  schema: S,
): Schema.Codec<S["Type"], S["Encoded"] | bigint, never, never> =>
  Schema.Union([Schema.Number, NumberFromBigInt]).pipe(
    Schema.decodeTo(schema, SchemaTransformation.passthrough({ strict: false })),
  );

/** An integer, decoded as a `number` whether the driver returns a number or a `bigint`. */
export const SqlInt: Schema.Codec<number, number | bigint, never, never> = orBigInt(Schema.Int);

// ---------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------

/**
 * Comparisons produce SQL booleans. SQLite returns them as `0 | 1`, Postgres
 * as `boolean`, and both return NULL when an operand is NULL (three-valued
 * logic), so the decoder accepts all of these.
 */
export const SqlBoolean: AnyCodec = Schema.NullOr(
  Schema.Union([Schema.Boolean, orBigInt(Schema.BooleanFromBit)]),
);

/**
 * A condition, for `where`, `having`, join conditions... It may be NULL
 * (unknown), which filters treat like `false`.
 */
export type Predicate<Tables extends string = never> = Expr<boolean | null, Tables>;

/** The result of a comparison over a `T`: NULL when `T` can be. */
export type Truth<T> = null extends T ? boolean | null : boolean;

/** A value that can stand on the right hand side of a comparison with `Expr<T>`. */
export type Operand<T, Tables extends string> = Expr<T, Tables> | NonNullable<T>;

/** A plain value bound against `e`: a parameter, cast if `e` asks for it. */
export const bindTo = (e: AnyExpr, value: unknown): Node =>
  e.bind ? e.bind(value) : param(value, e.schema);

const operand = (left: AnyExpr, right: unknown): Node =>
  isExpr(right) ? right.node : bindTo(left, right);

/**
 * Comparison operators. Two signatures, so that a plain value on the right
 * adds no tables: with one generic `R` and nothing to infer it from,
 * TypeScript would take it from the expected return type (inside a
 * `select({...})`, any table) and the query would require tables it does
 * not have.
 */
export interface Comparison {
  <T, L extends string>(left: Expr<T, L>, right: NoInfer<NonNullable<T>>): Expr<Truth<T>, L>;
  <T, L extends string, R extends string, U extends NoInfer<T> | null>(
    left: Expr<T, L>,
    right: Expr<U, R>,
  ): Expr<Truth<T | U>, L | R>;
}

const binary = (op: string): Comparison =>
  ((left: AnyExpr, right: unknown) =>
    make(raw(left.node, ` ${op} `, operand(left, right)), SqlBoolean)) as Comparison;

export const eq = binary("=");

/** Array operators (Postgres). `left @> right`: `left` has every element of `right`. */
export const arrayContains = binary("@>");
/** `left <@ right`: every element of `left` is in `right`. */
export const arrayContained = binary("<@");
/** `left && right`: the arrays share an element. */
export const arrayOverlaps = binary("&&");
export const ne = binary("<>");
export const gt = binary(">");
export const gte = binary(">=");
export const lt = binary("<");
export const lte = binary("<=");

/** A `LIKE` (or `ILIKE`) match against a pattern. */
export type PatternMatch = <T extends string | null, L extends string>(
  left: Expr<T, L>,
  pattern: string,
) => Expr<Truth<T>, L>;

const pattern =
  (render: (left: Node, pattern: Node) => Node): PatternMatch =>
  (left, p) =>
    make(render(left.node, param(p, Schema.String)), SqlBoolean);

/** Case-sensitive on Postgres; SQLite's `LIKE` ignores ASCII case. */
export const like: PatternMatch = pattern((l, p) => raw(l, " LIKE ", p));
export const notLike: PatternMatch = pattern((l, p) => raw(l, " NOT LIKE ", p));

/**
 * Case-insensitive `LIKE`: `ILIKE` on Postgres, `lower(a) LIKE lower(b)` on
 * SQLite (whose `lower` folds ASCII only).
 */
export const ilike: PatternMatch = pattern((l, p) =>
  variant({
    postgres: raw(l, " ILIKE ", p),
    sqlite: raw("lower(", l, ") LIKE lower(", p, ")"),
  }),
);
export const notIlike: PatternMatch = pattern((l, p) =>
  variant({
    postgres: raw(l, " NOT ILIKE ", p),
    sqlite: raw("lower(", l, ") NOT LIKE lower(", p, ")"),
  }),
);

/** Never NULL. */
export const isNull = <L extends string>(e: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(e.node, " IS NULL"), SqlBoolean);

/** Never NULL. */
export const isNotNull = <L extends string>(e: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(e.node, " IS NOT NULL"), SqlBoolean);

// ---------------------------------------------------------------------------
// Subqueries
// ---------------------------------------------------------------------------

export const SubqueryTypeId: unique symbol = Symbol.for("effect-orm/Subquery");
export type SubqueryTypeId = typeof SubqueryTypeId;

/**
 * A SELECT usable inside another query (`exists`, `inArray`, `scalar`).
 * `Row` is a result row; `Outer` the tables of the enclosing query it
 * correlates with, which that query must have.
 */
export interface Subquery<out Row, out Outer extends string = never> {
  readonly [SubqueryTypeId]: {
    readonly Row: (_: never) => Row;
    readonly Outer: (_: never) => Outer;
    readonly node: SubqueryNode;
    /** The schemas of the selected fields, in order. */
    readonly columns: ReadonlyArray<AnyCodec>;
  };
}

export type AnySubquery = Subquery<any, string>;

export const isSubquery = (u: unknown): u is AnySubquery =>
  typeof u === "object" && u !== null && SubqueryTypeId in u;

export type SubqueryOuter<Q> = Q extends Subquery<any, infer O> ? O : never;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/** The value of a subquery that selects exactly one field. */
export type ColumnValue<Row> = IsUnion<keyof Row> extends false ? Row[keyof Row] : never;

/** Fails to type check unless the subquery selects exactly one field. */
export type SingleColumn<Row> =
  IsUnion<keyof Row> extends false
    ? unknown
    : "This subquery must select exactly one field: select({ value: ... })";

const subqueryInfo = (q: AnySubquery) => q[SubqueryTypeId];

const singleColumn = (q: AnySubquery): AnyCodec => {
  const { columns } = subqueryInfo(q);
  if (columns.length !== 1) throw new Error("This subquery must select exactly one field");
  return columns[0]!;
};

const parenthesized = (q: AnySubquery): Node => raw("(", subqueryInfo(q).node, ")");

/** `EXISTS (subquery)`. Never NULL. */
export const exists = <O extends string>(query: Subquery<unknown, O>): Expr<boolean, O> =>
  make(raw("EXISTS ", parenthesized(query)), SqlBoolean);

/** `NOT EXISTS (subquery)`. Never NULL. */
export const notExists = <O extends string>(query: Subquery<unknown, O>): Expr<boolean, O> =>
  make(raw("NOT EXISTS ", parenthesized(query)), SqlBoolean);

/**
 * A subquery that selects one field, as a value: the first row's value, or
 * NULL when it returns no rows. More than one row is a database error.
 *
 *     select({ title: posts.title, comments: scalar(
 *       db.select({ n: count() }).from(comments).correlate(posts)
 *         .where(eq(comments.postId, posts.id))) })
 */
export const scalar = <Row, O extends string>(
  query: Subquery<Row, O> & SingleColumn<Row>,
): Expr<ColumnValue<Row> | null, O> => {
  const schema = singleColumn(query);
  return make(parenthesized(query), Schema.NullOr(schema));
};

/** `IN` / `NOT IN` over a list of values or a one-field subquery. */
export interface Membership {
  <T, L extends string>(
    left: Expr<T, L>,
    values: ReadonlyArray<NoInfer<NonNullable<T>>>,
  ): Expr<Truth<T>, L>;
  <T, L extends string, Row, O extends string>(
    left: Expr<T, L>,
    query: Subquery<Row, O> &
      SingleColumn<Row> &
      ([NonNullable<ColumnValue<Row>>] extends [NoInfer<NonNullable<T>>]
        ? unknown
        : "The subquery's field has a different type"),
  ): Expr<boolean | null, L | O>;
}

const membership = (op: "IN" | "NOT IN", empty: string): Membership =>
  ((left: AnyExpr, values: ReadonlyArray<unknown> | AnySubquery) => {
    if (isSubquery(values)) {
      singleColumn(values);
      return make(raw(left.node, ` ${op} `, parenthesized(values)), SqlBoolean);
    }
    if (values.length === 0) return make(raw(empty), SqlBoolean);
    const parts: Array<string | Node> = [left.node, ` ${op} (`];
    values.forEach((v, i) => {
      if (i > 0) parts.push(", ");
      parts.push(bindTo(left, v));
    });
    parts.push(")");
    return make(raw(...parts), SqlBoolean);
  }) as Membership;

/** An empty list matches nothing. */
export const inArray: Membership = membership("IN", "1 = 0");
/**
 * An empty list matches every row. Over a subquery, beware SQL's `NOT IN`:
 * one NULL among the subquery's values makes it NULL for every row.
 */
export const notInArray: Membership = membership("NOT IN", "1 = 1");

export const between = <T, L extends string>(
  e: Expr<T, L>,
  low: NoInfer<NonNullable<T>>,
  high: NoInfer<NonNullable<T>>,
): Expr<Truth<T>, L> =>
  make(raw(e.node, " BETWEEN ", bindTo(e, low), " AND ", bindTo(e, high)), SqlBoolean);

export const notBetween = <T, L extends string>(
  e: Expr<T, L>,
  low: NoInfer<NonNullable<T>>,
  high: NoInfer<NonNullable<T>>,
): Expr<Truth<T>, L> =>
  make(raw(e.node, " NOT BETWEEN ", bindTo(e, low), " AND ", bindTo(e, high)), SqlBoolean);

const junction =
  (op: "AND" | "OR") =>
  <Ps extends ReadonlyArray<Predicate<string>>>(
    ...predicates: Ps
  ): Expr<Truth<ExprType<Ps[number]>>, ExprTables<Ps[number]>> => {
    if (predicates.length === 0) return make(raw(op === "AND" ? "1 = 1" : "1 = 0"), SqlBoolean);
    const parts: Array<string | Node> = ["("];
    predicates.forEach((p, i) => {
      if (i > 0) parts.push(` ${op} `);
      parts.push(p.node);
    });
    parts.push(")");
    return make(raw(...parts), SqlBoolean);
  };

export const and = junction("AND");
export const or = junction("OR");

export const not = <T extends boolean | null, L extends string>(p: Expr<T, L>): Expr<T, L> =>
  make(raw("NOT (", p.node, ")"), SqlBoolean);

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

const aggregate = <T, Tables extends string>(node: Node, schema: AnyCodec): Aggregate<T, Tables> =>
  make<T, Tables>(node, schema, false) as Aggregate<T, Tables>;

export function count(): Aggregate<number>;
export function count<L extends string>(e: Expr<unknown, L>): Aggregate<number, L>;
export function count(e?: AnyExpr): Aggregate<number, string> {
  return aggregate(e ? raw("count(", e.node, ")") : raw("count(*)"), SqlNumber);
}

export const countDistinct = <L extends string>(e: Expr<unknown, L>): Aggregate<number, L> =>
  aggregate(raw("count(DISTINCT ", e.node, ")"), SqlNumber);

/** `sum`, `avg`, `min`, `max` are `null` over an empty set. */
export const sum = <L extends string>(e: Expr<number | null, L>): Aggregate<number | null, L> =>
  aggregate(raw("sum(", e.node, ")"), Schema.NullOr(SqlNumber));
export const avg = <L extends string>(e: Expr<number | null, L>): Aggregate<number | null, L> =>
  aggregate(raw("avg(", e.node, ")"), Schema.NullOr(SqlNumber));
export const min = <T, L extends string>(e: Expr<T, L>): Aggregate<T | null, L> =>
  aggregate(raw("min(", e.node, ")"), Schema.NullOr(e.schema));
export const max = <T, L extends string>(e: Expr<T, L>): Aggregate<T | null, L> =>
  aggregate(raw("max(", e.node, ")"), Schema.NullOr(e.schema));

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

export interface OrderTerm<out Tables extends string = never> {
  readonly _tag: "OrderTerm";
  readonly expr: Expr<unknown, Tables>;
  readonly direction: "ASC" | "DESC";
}

export const asc = <L extends string>(expr: Expr<unknown, L>): OrderTerm<L> => ({
  _tag: "OrderTerm",
  expr,
  direction: "ASC",
});
export const desc = <L extends string>(expr: Expr<unknown, L>): OrderTerm<L> => ({
  _tag: "OrderTerm",
  expr,
  direction: "DESC",
});

// ---------------------------------------------------------------------------
// Raw SQL
// ---------------------------------------------------------------------------

export interface SqlExpr<T, Tables extends string> extends Expr<T, Tables> {
  /** Attach a schema that decodes (and checks) the raw expression's result. */
  readonly as: <S extends AnyCodec>(schema: S) => Expr<S["Type"], Tables>;
  /** The same as `as`, under Drizzle's name. */
  readonly mapWith: <S extends AnyCodec>(schema: S) => Expr<S["Type"], Tables>;
}

/** The tables an interpolated value references: an expression's, or a subquery's outer scope. */
type ChunkTables<A> = A extends AnyExpr
  ? ExprTables<A>
  : A extends AnySubquery
    ? SubqueryOuter<A>
    : never;

type InterpolatedTables<Args extends ReadonlyArray<unknown>> = ChunkTables<Args[number]>;

const sqlExpr = <Tables extends string>(node: Node): SqlExpr<unknown, Tables> => ({
  ...make(node, Schema.Unknown),
  as: (schema) => make(node, schema),
  mapWith: (schema) => make(node, schema),
});

/** An expression is inlined, a subquery parenthesized, anything else bound as a parameter. */
const chunk = (a: unknown): Node =>
  isExpr(a)
    ? a.node
    : isSubquery(a)
      ? parenthesized(a)
      : Statement.isFragment(a)
        ? fragment(a)
        : hasProperty(a, Statement.SegmentTypeId)
          ? fragment(Statement.fragment([a as Statement.Segment]))
          : param(a, Schema.Unknown);

/**
 * Raw SQL with typed interpolation, in the spirit of Drizzle's `sql` tag.
 *
 * Interpolated expressions are inlined, subqueries are inlined in
 * parentheses, `effect/sql` fragments (such as `` sql`…` `` from an
 * `SqlClient`, or its `sql("name")`) are spliced in for the driver to
 * compile, and any other value becomes a bound parameter. The tables
 * referenced by interpolated expressions are tracked, so a raw fragment
 * still cannot sneak a foreign table into a query.
 *
 * The result type is `unknown` until a schema is attached with `.as(schema)`:
 *
 *     sql`length(${users.name})`.as(Schema.Number)  // Expr<number, "users">
 *
 * `sql.raw`, `sql.identifier`, `sql.join` and `sql.empty` build fragments
 * to interpolate.
 */
export const sql: {
  <const Args extends ReadonlyArray<unknown>>(
    strings: TemplateStringsArray,
    ...args: Args
  ): SqlExpr<unknown, InterpolatedTables<Args>>;
  /**
   * Trusted SQL text, spliced in as is. Never pass it user input: that is
   * what interpolated parameters are for.
   */
  readonly raw: (text: string) => SqlExpr<unknown, never>;
  /** A table, column or other name, quoted by the dialect. */
  readonly identifier: (name: string) => SqlExpr<unknown, never>;
  /**
   * Fragments joined by `separator` (nothing by default, as in Drizzle).
   * Expressions are inlined, other values bound as parameters; a string
   * separator is SQL text, like `sql.raw`.
   *
   *     sql`(${sql.join(ids, sql`, `)})`
   */
  readonly join: <const Chunks extends ReadonlyArray<unknown>, Sep extends AnyExpr | string = "">(
    chunks: Chunks,
    separator?: Sep,
  ) => SqlExpr<unknown, InterpolatedTables<Chunks> | ChunkTables<Sep>>;
  /** No SQL at all, for optional fragments. */
  readonly empty: () => SqlExpr<unknown, never>;
} = Object.assign(
  <const Args extends ReadonlyArray<unknown>>(
    strings: TemplateStringsArray,
    ...args: Args
  ): SqlExpr<unknown, InterpolatedTables<Args>> => {
    const parts: Array<string | Node> = [];
    strings.forEach((s, i) => {
      parts.push(s);
      if (i < args.length) parts.push(chunk(args[i]));
    });
    return sqlExpr(raw(...parts));
  },
  {
    raw: (text: string) => sqlExpr<never>(raw(text)),
    identifier: (name: string) => sqlExpr<never>(identifier(name)),
    join: (chunks: ReadonlyArray<unknown>, separator: AnyExpr | string = "") => {
      const sep: string | Node = typeof separator === "string" ? separator : separator.node;
      const parts: Array<string | Node> = [];
      chunks.forEach((c, i) => {
        if (i > 0) parts.push(sep);
        parts.push(chunk(c));
      });
      return sqlExpr(raw(...parts));
    },
    empty: () => sqlExpr<never>(raw()),
  },
) as any;
