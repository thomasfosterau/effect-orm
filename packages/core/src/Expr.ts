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

/**
 * An `effect/sql` fragment (e.g. from `` sql`…` `` of an `SqlClient`, or a
 * builder's `.toFragment()`), spliced into the statement as is: the driver
 * compiles its identifiers, parameters and helpers.
 */
export interface FragmentNode {
  readonly _tag: "Fragment";
  readonly fragment: Statement.Fragment;
}

export type Node = ColumnNode | ParamNode | RawNode | VariantNode | FragmentNode;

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

/** Every table (or alias) referenced by a node. */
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
// Operators
// ---------------------------------------------------------------------------

/**
 * Comparisons produce SQL booleans. SQLite returns them as `0 | 1`, Postgres
 * as `boolean`, and both return NULL when an operand is NULL (three-valued
 * logic), so the decoder accepts all of these.
 */
export const SqlBoolean: AnyCodec = Schema.NullOr(
  Schema.Union([Schema.Boolean, Schema.BooleanFromBit]),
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
  <T, L extends string, R extends string>(
    left: Expr<T, L>,
    right: Expr<NoInfer<T>, R>,
  ): Expr<Truth<T>, L | R>;
}

const binary = (op: string): Comparison =>
  ((left: AnyExpr, right: unknown) =>
    make(raw(left.node, ` ${op} `, operand(left, right)), SqlBoolean)) as Comparison;

export const eq = binary("=");
export const ne = binary("<>");
export const gt = binary(">");
export const gte = binary(">=");
export const lt = binary("<");
export const lte = binary("<=");

export const like = <T extends string | null, L extends string>(
  left: Expr<T, L>,
  pattern: string,
): Expr<Truth<T>, L> => make(raw(left.node, " LIKE ", param(pattern, Schema.String)), SqlBoolean);

/** Never NULL. */
export const isNull = <L extends string>(e: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(e.node, " IS NULL"), SqlBoolean);

/** Never NULL. */
export const isNotNull = <L extends string>(e: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(e.node, " IS NOT NULL"), SqlBoolean);

export const inArray = <T, L extends string>(
  left: Expr<T, L>,
  values: ReadonlyArray<NoInfer<NonNullable<T>>>,
): Expr<Truth<T>, L> => {
  if (values.length === 0) return make(raw("1 = 0"), SqlBoolean);
  const parts: Array<string | Node> = [left.node, " IN ("];
  values.forEach((v, i) => {
    if (i > 0) parts.push(", ");
    parts.push(bindTo(left, v));
  });
  parts.push(")");
  return make(raw(...parts), SqlBoolean);
};

export const between = <T, L extends string>(
  e: Expr<T, L>,
  low: NoInfer<NonNullable<T>>,
  high: NoInfer<NonNullable<T>>,
): Expr<Truth<T>, L> =>
  make(raw(e.node, " BETWEEN ", bindTo(e, low), " AND ", bindTo(e, high)), SqlBoolean);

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
 * A numeric result, however the driver returns it: SQLite and PGlite as a
 * number, `@effect/sql-pg` int8 as a `bigint`, numeric (e.g. `avg`) and
 * node-postgres int8 as a string.
 */
export const SqlNumber: Schema.Codec<number, number | string | bigint, never, never> = Schema.Union(
  [Schema.Number, Schema.NumberFromString, NumberFromBigInt],
);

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
}

type InterpolatedTables<Args extends ReadonlyArray<unknown>> = ExprTables<
  Extract<Args[number], AnyExpr>
>;

/**
 * Raw SQL with typed interpolation, in the spirit of Drizzle's `sql` tag.
 *
 * Interpolated expressions and `effect/sql` fragments (such as
 * `` sql`…` `` from an `SqlClient`, or `sql("name")`) are inlined, any other
 * value becomes a bound parameter. The tables referenced by interpolated expressions are tracked, so
 * a raw fragment still cannot sneak a foreign table into a query.
 *
 * The result type is `unknown` until a schema is attached with `.as(schema)`:
 *
 *     sql`length(${users.name})`.as(Schema.Number)  // Expr<number, "users">
 */
export const sql = <const Args extends ReadonlyArray<unknown>>(
  strings: TemplateStringsArray,
  ...args: Args
): SqlExpr<unknown, InterpolatedTables<Args>> => {
  const parts: Array<string | Node> = [];
  strings.forEach((s, i) => {
    parts.push(s);
    if (i < args.length) {
      const a = args[i];
      parts.push(
        isExpr(a)
          ? a.node
          : Statement.isFragment(a)
            ? fragment(a)
            : hasProperty(a, Statement.SegmentTypeId)
              ? fragment(Statement.fragment([a as Statement.Segment]))
              : param(a, Schema.Unknown),
      );
    }
  });
  const node = raw(...parts);
  return {
    ...make(node, Schema.Unknown),
    as: (schema) => make(node, schema),
  };
};
