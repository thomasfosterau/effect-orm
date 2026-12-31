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
import type { SqlNullable } from "./internal/wire.ts";
import * as Option from "effect/Option";
import * as MutableHashSet from "effect/MutableHashSet";
import { definedKeys, type Omittable } from "./internal/defined.ts";
import { DeclarationError } from "./DeclarationError.ts";
import { hasProperty, isObjectOrArray, isString, isTagged } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Statement from "effect/sql/Statement";
import type { Compiler, PostgresOnly } from "./Dialect.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import { FloatOrText } from "./internal/float.ts";
import { isTable, tableRef } from "./internal/table-ref.ts";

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
  readonly variants: Readonly<globalThis.Record<string, Node>>;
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
export const variant = (variants: Readonly<globalThis.Record<string, Node>>): VariantNode => ({
  _tag: "Variant",
  variants,
});

export const raw = (...parts: ReadonlyArray<string | Node>): RawNode => ({ _tag: "Raw", parts });
export const fragment = (frag: Statement.Fragment): FragmentNode => ({
  _tag: "Fragment",
  fragment: frag,
});
/**
 * A bound parameter. A plain value bound against a nullable codec is encoded
 * with the codec of the value inside, so `eq(users.bio, "x")` needs no
 * `Option.some`.
 */
export const param = (value: unknown, encoder: AnyCodec): ParamNode => ({
  _tag: "Param",
  value,
  encoder: encoderFor(encoder, value),
});

/**
 * The codec that encodes `value` for a column or expression of `schema`: a
 * plain value against a nullable codec is encoded with the codec inside it.
 */
export const encoderFor = (schema: AnyCodec, value: unknown): AnyCodec =>
  Option.isOption(value) ? schema : nonNull(schema);

export const identifier = (name: string): IdentifierNode => ({ _tag: "Identifier", name });

/**
 * Every table (or alias) referenced by a node. A subquery is its own scope:
 * the tables it reads are not referenced by the enclosing expression.
 */
export const tablesOf = (
  node: Node,
  acc: MutableHashSet.MutableHashSet<string> = MutableHashSet.empty(),
): MutableHashSet.MutableHashSet<string> => {
  switch (node._tag) {
    case "Column":
      MutableHashSet.add(acc, node.table);
      break;
    case "Raw":
      Array.forEach(node.parts, (part) => {
        if (!isString(part)) tablesOf(part, acc);
      });
      break;
    case "Variant":
      Array.forEach(Record.values(node.variants), (value) => {
        tablesOf(value, acc);
      });
      break;
  }
  return acc;
};

/** The SQL names of the tables read by the subqueries inside a node. */
export const subquerySources = (
  node: Node,
  acc: MutableHashSet.MutableHashSet<string> = MutableHashSet.empty(),
): MutableHashSet.MutableHashSet<string> => {
  switch (node._tag) {
    case "Subquery":
      Array.forEach(node.sources, (source) => {
        MutableHashSet.add(acc, source);
      });
      break;
    case "Raw":
      Array.forEach(node.parts, (part) => {
        if (!isString(part)) subquerySources(part, acc);
      });
      break;
    case "Variant":
      Array.forEach(Record.values(node.variants), (value) => {
        subquerySources(value, acc);
      });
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
   * When `true` (the default) the selected value becomes `Option<T>` if any of
   * the referenced tables is on the nullable side of an outer join.
   * Aggregates such as `count` set this to `false`.
   */
  readonly propagatesNull: boolean;
  /**
   * How to render the expression in a select list, when that differs from
   * `node` (e.g. Postgres `jsonb` results are selected as `::text`, so every
   * driver returns JSON text for `schema` to parse).
   */
  readonly selectNode?: Node;
  /** The SQL name of the view column this expression defines (see `named`). */
  readonly columnName?: string;
  /**
   * How to bind a plain value compared with this expression. Defaults to a
   * parameter encoded with `schema` (e.g. `jsonb` expressions add a cast).
   */
  readonly bind?: (value: unknown) => Node;
}

export type AnyExpr = Expr<any, string>;

/** Marker for expressions whose nullability does not depend on joins. */
export interface Aggregate<out T, out Tables extends string = never> extends Expr<T, Tables> {
  readonly propagatesNull: false;
}

export type ExprType<E> = E extends Expr<infer T, any> ? T : never;
export type ExprTables<E> = E extends Expr<any, infer Tb> ? Tb : never;

// SAFETY: the brand is a phantom type: nothing reads it at run time.
const phantom = {} as Expr<any, any>[ExprTypeId];

export const make = <T, Tables extends string = never>(
  node: Node,
  schema: AnyCodec,
  propagatesNull = true,
): Expr<T, Tables> => ({ [ExprTypeId]: phantom, node, schema, propagatesNull });

export const isExpr = (input: unknown): input is AnyExpr =>
  isObjectOrArray(input) && ExprTypeId in input;

/**
 * @internal A clause's expression. Anything else is a declaration error that
 * names the clause, e.g. another library's `sql` object left over in a port.
 */
export const clauseNode = (clause: string, entry: unknown): Node => {
  if (isExpr(entry)) return entry.node;
  throw new DeclarationError({
    message: `${clause} takes effect-orm expressions, not ${entry === null ? "null" : isObjectOrArray(entry) ? `a ${entry.constructor?.name ?? "plain object"}` : typeof entry}`,
  });
};

// ---------------------------------------------------------------------------
// NULL
// ---------------------------------------------------------------------------

/**
 * A value SQL may return as NULL: `Option<A>`, never `Option<Option<A>>`.
 * Rows and expressions model NULL as `Option.none()`.
 */
export type Nullable<T> = Option.Option<NonNull<T>>;

/** The value of `T` when it isn't NULL. */
export type NonNull<T> = T extends Option.Option<infer A> ? A : T;

/** `true` when SQL may return NULL for a `T` (for any member of a union). */
export type IsNullable<T> = true extends (T extends Option.Option<any> ? true : false)
  ? true
  : false;

/** `T`, or the same value where SQL may return NULL. */
export type OrNullable<T> = NonNull<T> | Nullable<T>;

/** A union of `A` and `Option<A>` as the one type a NULL-able result has. */
export type Normalize<T> = NullableIf<T, T>;

/** `T`, made nullable when `When` is. */
export type NullableIf<When, T> = IsNullable<When> extends true ? Nullable<T> : T;

const innerCodecs = new WeakMap<AnyCodec, AnyCodec>();
const nullableCodecs = new WeakMap<AnyCodec, AnyCodec>();

/**
 * The codec of a value that may be NULL: `Option.none()` for NULL and
 * `Option.some(a)` for a value `schema` decodes. A nullable codec is its own
 * nullable codec.
 */
export const nullable = <S extends AnyCodec>(
  schema: S,
): Schema.Codec<Nullable<S["Type"]>, SqlNullable<S["Encoded"]>, never, never> => {
  if (innerCodecs.has(schema)) return schema;
  const known = nullableCodecs.get(schema);
  if (known !== undefined) return known;
  const codec: AnyCodec = Schema.OptionFromNullOr(schema);
  innerCodecs.set(codec, schema);
  nullableCodecs.set(schema, codec);
  return codec;
};

/** `true` when `schema` decodes NULL to `Option.none()`. */
export const isNullable = (schema: AnyCodec): boolean => innerCodecs.has(schema);

/** The codec of the value inside a nullable codec, or `schema` itself. */
export const nonNull = (schema: AnyCodec): AnyCodec => innerCodecs.get(schema) ?? schema;

/** `nullable(schema)` when any of `when` is nullable, else `schema`. */
export const nullableIf = (schema: AnyCodec, ...when: ReadonlyArray<AnyCodec>): AnyCodec =>
  when.some(isNullable) ? nullable(schema) : schema;

// ---------------------------------------------------------------------------
// Result codecs
// ---------------------------------------------------------------------------

/**
 * An int8 the driver returns as a `bigint` (as `@effect/sql-pg` does),
 * decoded as a `number`. Exact up to `Number.MAX_SAFE_INTEGER`.
 */
export const NumberFromBigInt = Schema.BigInt.pipe(
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform({
      decode: (total: bigint) => Number(total),
      encode: (total: number) => BigInt(total),
    }),
  ),
);
/** The type `NumberFromBigInt` decodes to. */
export type NumberFromBigInt = typeof NumberFromBigInt.Type;

/**
 * A 64-bit integer the driver returns as a number (PGlite int8, SQLite
 * without `SqlClient.SafeIntegers`), decoded as a `bigint`.
 */
export const BigIntFromInt = Schema.Int.pipe(
  Schema.decodeTo(
    Schema.BigInt,
    SchemaTransformation.transform({
      decode: (total: number) => BigInt(total),
      encode: (total: bigint) => Number(total),
    }),
  ),
);
/** The type `BigIntFromInt` decodes to. */
export type BigIntFromInt = typeof BigIntFromInt.Type;

/**
 * A numeric result, however the driver returns it: SQLite and PGlite as a
 * number, `@effect/sql-pg` int8 as a `bigint`, numeric (e.g. `avg`) and
 * node-postgres int8 as a string.
 */
export const SqlNumber: Schema.Codec<number, number | string | bigint, never, never> = Schema.Union(
  [FloatOrText, NumberFromBigInt],
);
/** The type `SqlNumber` decodes to. */
export type SqlNumber = typeof SqlNumber.Type;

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
  Schema.Union([Schema.Finite, NumberFromBigInt]).pipe(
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
export const SqlBoolean: Schema.Codec<boolean, boolean | number | bigint, never, never> =
  Schema.Union([Schema.Boolean, orBigInt(Schema.BooleanFromBit)]);
/** The type `SqlBoolean` decodes to. */
export type SqlBoolean = typeof SqlBoolean.Type;

/**
 * A function's result codec: `schema`, nullable when any expression among
 * `args` may be NULL (a plain value never is), as SQL functions are.
 */
export const resultOf = (schema: AnyCodec, ...args: ReadonlyArray<unknown>): AnyCodec =>
  nullableIf(schema, ...args.flatMap((arg) => (isExpr(arg) ? [arg.schema] : [])));

/** `SqlBoolean`, NULL (`Option.none()`) when any of `operands` may be NULL. */
export const truthOf = (...operands: ReadonlyArray<unknown>): AnyCodec =>
  resultOf(SqlBoolean, ...operands);

/**
 * A condition, for `where`, `having`, join conditions... It may be NULL
 * (unknown), which filters treat like `false`.
 */
export type Predicate<Tables extends string = never> = Expr<OrNullable<boolean>, Tables>;

/** The result of a comparison over a `T`: NULL when `T` can be. */
export type Truth<T> = NullableIf<T, boolean>;

/** A value that can stand on the right hand side of a comparison with `Expr<T>`. */
export type Operand<T, Tables extends string> = Expr<T, Tables> | NonNull<T>;

/** A plain value bound against `e`: a parameter, cast if `e` asks for it. */
export const bindTo = (anyExpr: AnyExpr, value: unknown): Node =>
  anyExpr.bind ? anyExpr.bind(value) : param(value, anyExpr.schema);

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
  <T, L extends string>(left: Expr<T, L>, right: NoInfer<NonNull<T>>): Expr<Truth<T>, L>;
  <T, L extends string, R extends string, U extends OrNullable<NoInfer<T>>>(
    left: Expr<T, L>,
    right: Expr<U, R>,
  ): Expr<Truth<T | U>, L | R>;
}

const binary = (op: string): Comparison =>
  // SAFETY: the implementation takes the operands `Comparison`'s overloads accept, and its result
  // is the boolean they state.
  ((left: AnyExpr, right: unknown) =>
    make(raw(left.node, ` ${op} `, operand(left, right)), truthOf(left, right))) as Comparison;

export const eq = binary("=");

/** A comparison only Postgres has: its tables include `Dialect.PostgresOnly`. */
export interface PostgresComparison {
  <T, L extends string>(
    left: Expr<T, L>,
    right: NoInfer<NonNull<T>>,
  ): Expr<Truth<T>, L | PostgresOnly>;
  <T, L extends string, R extends string, U extends OrNullable<NoInfer<T>>>(
    left: Expr<T, L>,
    right: Expr<U, R>,
  ): Expr<Truth<T | U>, L | R | PostgresOnly>;
}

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
export type PatternMatch = <T extends OrNullable<string>, L extends string>(
  left: Expr<T, L>,
  pattern: string,
) => Expr<Truth<T>, L>;

const pattern =
  (render: (left: Node, pattern: Node) => Node): PatternMatch =>
  (left, path) =>
    make(render(left.node, param(path, Schema.String)), truthOf(left));

/** Case-sensitive on Postgres; SQLite's `LIKE` ignores ASCII case. */
export const like: PatternMatch = pattern((firstNode, secondNode) =>
  raw(firstNode, " LIKE ", secondNode),
);
export const notLike: PatternMatch = pattern((firstNode, secondNode) =>
  raw(firstNode, " NOT LIKE ", secondNode),
);

/**
 * Case-insensitive `LIKE`: `ILIKE` on Postgres, `lower(a) LIKE lower(b)` on
 * SQLite (whose `lower` folds ASCII only).
 */
export const ilike: PatternMatch = pattern((firstNode, secondNode) =>
  variant({
    postgres: raw(firstNode, " ILIKE ", secondNode),
    sqlite: raw("lower(", firstNode, ") LIKE lower(", secondNode, ")"),
  }),
);
export const notIlike: PatternMatch = pattern((firstNode, secondNode) =>
  variant({
    postgres: raw(firstNode, " NOT ILIKE ", secondNode),
    sqlite: raw("lower(", firstNode, ") NOT LIKE lower(", secondNode, ")"),
  }),
);

/** Never NULL. */
export const isNull = <L extends string>(expr: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(expr.node, " IS NULL"), SqlBoolean);

/** Never NULL. */
export const isNotNull = <L extends string>(expr: Expr<unknown, L>): Expr<boolean, L> =>
  make(raw(expr.node, " IS NOT NULL"), SqlBoolean);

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

export const isSubquery = <A>(input: A): input is A & AnySubquery =>
  isObjectOrArray(input) && SubqueryTypeId in input;

export type SubqueryOuter<Q> = Q extends Subquery<any, infer O> ? O : never;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/** The value of a subquery that selects exactly one field. */
export type ColumnValue<Row> = IsUnion<keyof Row> extends false ? Row[keyof Row] : never;

/** Fails to type check unless the subquery selects exactly one field. */
export type SingleColumn<Row> =
  IsUnion<keyof Row> extends false
    ? unknown
    : "This subquery must select exactly one field: select({ value: ... })";

const subqueryInfo = (anySubquery: AnySubquery) => anySubquery[SubqueryTypeId];

/** @internal The codec of a one-field subquery's field; throws for any other. */
export const singleColumn = (anySubquery: AnySubquery): AnyCodec => {
  const { columns } = subqueryInfo(anySubquery);
  if (columns.length !== 1)
    throw new DeclarationError({ message: "This subquery must select exactly one field" });
  return Array.getUnsafe(columns, 0);
};

/** @internal A subquery's SQL in parentheses. */
export const parenthesized = (anySubquery: AnySubquery): Node =>
  raw("(", subqueryInfo(anySubquery).node, ")");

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
): Expr<Nullable<ColumnValue<Row>>, O> => {
  const schema = singleColumn(query);
  return make(parenthesized(query), nullable(schema));
};

/** The value of a row of expressions: a tuple, NULL-able if any element is. */
export type RowValue<Es extends ReadonlyArray<AnyExpr>> = NullableIf<
  ExprType<Es[number]>,
  { readonly [K in keyof Es]: ExprType<Es[K]> }
>;

/**
 * A row value, `(a, b, ...)`, to compare with another row or a tuple of plain
 * values (compared left to right, as a sort compares): keyset pagination's
 * `gt(row(posts.at, posts.id), [lastAt, lastId])`, or a tuple `IN` list:
 * `inArray(row(t.a, t.b), [[1, "x"], [2, "y"]])`. Both dialects.
 */
export const row = <const Es extends readonly [AnyExpr, AnyExpr, ...Array<AnyExpr>]>(
  ...es: Es
): Expr<RowValue<Es>, ExprTables<Es[number]>> => {
  const parts: globalThis.Array<Node | string> = ["("];
  es.forEach((anyExpr, index) => parts.push(...(index ? [", "] : []), anyExpr.node));
  parts.push(")");
  return {
    ...make(raw(...parts), nullableIf(Schema.Unknown, ...es.map((anyExpr) => anyExpr.schema))),
    bind: (value: unknown) => {
      if (!globalThis.Array.isArray(value) || value.length !== es.length)
        throw new DeclarationError({ message: `A row of ${es.length} values was expected` });
      const values: ReadonlyArray<unknown> = value;
      const bound: globalThis.Array<Node | string> = ["("];
      es.forEach((anyExpr, index) =>
        bound.push(...(index ? [", "] : []), bindTo(anyExpr, values[index])),
      );
      bound.push(")");
      return raw(...bound);
    },
  };
};

/** `IN` / `NOT IN` over a list of values or a one-field subquery. */
export interface Membership {
  <T, L extends string>(
    left: Expr<T, L>,
    values: ReadonlyArray<NoInfer<NonNull<T>>>,
  ): Expr<Truth<T>, L>;
  <T, L extends string, Row, O extends string>(
    left: Expr<T, L>,
    query: Subquery<Row, O> &
      SingleColumn<Row> &
      ([NonNull<ColumnValue<Row>>] extends [NoInfer<NonNull<T>>]
        ? unknown
        : "The subquery's field has a different type"),
  ): Expr<Nullable<boolean>, L | O>;
}

const membership = (op: "IN" | "NOT IN", empty: string): Membership =>
  // SAFETY: the implementation takes the operands `Membership`'s overloads accept, and its result
  // is the boolean they state.
  ((left: AnyExpr, values: ReadonlyArray<unknown> | AnySubquery) => {
    if (isSubquery(values)) {
      singleColumn(values);
      return make(raw(left.node, ` ${op} `, parenthesized(values)), nullable(SqlBoolean));
    }
    if (Array.isReadonlyArrayEmpty(values)) return make(raw(empty), truthOf(left));
    const parts: globalThis.Array<string | Node> = [left.node, ` ${op} (`];
    values.forEach((value, index) => {
      if (index > 0) parts.push(", ");
      parts.push(bindTo(left, value));
    });
    parts.push(")");
    return make(raw(...parts), truthOf(left));
  }) as Membership;

/** An empty list matches nothing. */
export const inArray: Membership = membership("IN", "1 = 0");
/**
 * An empty list matches every row. Over a subquery, beware SQL's `NOT IN`:
 * one NULL among the subquery's values makes it NULL for every row.
 */
export const notInArray: Membership = membership("NOT IN", "1 = 1");

export const between = <T, L extends string>(
  expr: Expr<T, L>,
  low: NoInfer<NonNull<T>>,
  high: NoInfer<NonNull<T>>,
): Expr<Truth<T>, L> =>
  make(raw(expr.node, " BETWEEN ", bindTo(expr, low), " AND ", bindTo(expr, high)), truthOf(expr));

export const notBetween = <T, L extends string>(
  expr: Expr<T, L>,
  low: NoInfer<NonNull<T>>,
  high: NoInfer<NonNull<T>>,
): Expr<Truth<T>, L> =>
  make(
    raw(expr.node, " NOT BETWEEN ", bindTo(expr, low), " AND ", bindTo(expr, high)),
    truthOf(expr),
  );

/**
 * `and(...)` of conditions that were all `undefined`: true of every row, which
 * an update or delete takes as a mistake.
 */
const unfiltered = raw("1 = 1");

const junction =
  (op: "AND" | "OR") =>
  <Ps extends ReadonlyArray<Omittable<Predicate<string>>>>(
    ...all: Ps
  ): Expr<Truth<ExprType<Ps[number]>>, ExprTables<Ps[number]>> => {
    const name = op === "AND" ? "and" : "or";
    const predicates = all.flatMap((predicate) => {
      if (predicate === undefined) return [];
      const node = clauseNode(name, predicate);
      return op === "AND" && node === unfiltered ? [] : [predicate];
    });
    if (Array.isReadonlyArrayEmpty(predicates)) {
      const none = op === "OR" ? raw("1 = 0") : raw("1 = 1");
      return make(op === "OR" || Array.isReadonlyArrayEmpty(all) ? none : unfiltered, SqlBoolean);
    }
    const parts: globalThis.Array<string | Node> = ["("];
    predicates.forEach((predicate, index) => {
      if (index > 0) parts.push(` ${op} `);
      parts.push(predicate.node);
    });
    parts.push(")");
    return make(raw(...parts), truthOf(...predicates));
  };

/**
 * Every condition. `undefined` ones are left out, so an optional filter is
 * `and(eq(a, x), q ? like(b, q) : undefined)`; with none left, it is true.
 */
export const and = junction("AND");
/** Any condition. `undefined` ones are left out; with none left, it is false. */
export const or = junction("OR");

/**
 * @internal An update's or delete's condition. One whose parts were all
 * `undefined` would reach every row, so it has to be asked for with `.all()`.
 */
export const writeCondition = (clause: string, entry: unknown): Node => {
  const node = clauseNode(clause, entry);
  if (node === unfiltered)
    throw new DeclarationError({
      message: `${clause}: every condition was undefined, which would reach the whole table; use .all() for that`,
    });
  return node;
};

export const not = <T extends OrNullable<boolean>, L extends string>(
  expr: Expr<T, L>,
): Expr<T, L> => make(raw("NOT (", expr.node, ")"), truthOf(expr));

// ---------------------------------------------------------------------------
// Conditional and null expressions
// ---------------------------------------------------------------------------

/** `a IS DISTINCT FROM b`: `<>` that treats NULL as a value. Never NULL. */
interface DistinctFrom {
  <T, L extends string>(left: Expr<T, L>, right: NoInfer<OrNullable<T>>): Expr<boolean, L>;
  <T, L extends string, R extends string, U extends OrNullable<NoInfer<T>>>(
    left: Expr<T, L>,
    right: Expr<U, R>,
  ): Expr<boolean, L | R>;
}
export const isDistinctFrom: DistinctFrom =
  // SAFETY: the implementation takes the operands `DistinctFrom`'s overloads accept, and is never NULL.
  ((left: AnyExpr, right: unknown) =>
    make(distinct(left, right, "IS DISTINCT FROM", "IS NOT"), SqlBoolean)) as any;

/** `a IS NOT DISTINCT FROM b`: `=` that treats NULL as a value. Never NULL. */
export const isNotDistinctFrom: DistinctFrom =
  // SAFETY: the implementation takes the operands `DistinctFrom`'s overloads accept, and is never NULL.
  ((left: AnyExpr, right: unknown) =>
    make(distinct(left, right, "IS NOT DISTINCT FROM", "IS"), SqlBoolean)) as any;

function distinct(left: AnyExpr, right: unknown, pg: string, sqlite: string): Node {
  const match = Option.isOption(right)
    ? Option.match(right, { onNone: () => raw("NULL"), onSome: (value) => operand(left, value) })
    : operand(left, right);
  return variant({
    postgres: raw("(", left.node, ` ${pg} `, match, ")"),
    sqlite: raw("(", left.node, ` ${sqlite} `, match, ")"),
  });
}

/** Whether any of `Args` (expressions or plain values) can never be NULL. */
type AnyNonNull<Args extends ReadonlyArray<unknown>> = true extends (
  Args[number] extends infer A
    ? A extends Expr<infer U, any>
      ? IsNullable<U> extends true
        ? false
        : true
      : true
    : never
)
  ? true
  : false;

/** The tables of the expressions among `Args`. */
type ArgTables<Args extends ReadonlyArray<unknown>> = Args[number] extends infer A
  ? A extends Expr<any, infer L>
    ? L
    : never
  : never;

/** Expressions, or plain values of the same type. */
type SameTypeArgs<T> = ReadonlyArray<Expr<OrNullable<NoInfer<T>>, string> | NoInfer<NonNull<T>>>;

/**
 * `COALESCE(a, b, ...)`: the first argument that is not NULL. NULL only when
 * every argument can be, so `coalesce(users.age, 0)` is an `Expr<number>`.
 * Plain values are bound with the first expression's schema.
 */
export const coalesce = <T, L extends string, const Rest extends SameTypeArgs<T>>(
  first: Expr<T, L>,
  ...rest: Rest
): Expr<AnyNonNull<Rest> extends true ? NonNull<T> : T, L | ArgTables<Rest>> => {
  const parts: globalThis.Array<string | Node> = ["COALESCE(", first.node];
  Array.forEach(rest, (value) => {
    parts.push(", ", operand(first, value));
  });
  parts.push(")");
  // A plain fallback value is never NULL, even when the other arguments' table is outer-joined.
  const propagatesNull = rest.every(isExpr);
  return {
    ...make(raw(...parts), firstNonNull(first, rest), propagatesNull),
    ...definedKeys({ bind: first.bind }),
  };
};

/** `first`'s codec, nullable only when every argument may be NULL. */
const firstNonNull = (first: AnyExpr, rest: ReadonlyArray<unknown>): AnyCodec =>
  [first, ...rest].every((value) => isExpr(value) && isNullable(value.schema))
    ? first.schema
    : nonNull(first.schema);

/** `NULLIF(a, b)`: NULL when `a = b`, otherwise `a`. */
interface Nullif {
  <T, L extends string>(left: Expr<T, L>, right: NoInfer<NonNull<T>>): Expr<Nullable<T>, L>;
  <T, L extends string, R extends string>(
    left: Expr<T, L>,
    right: Expr<OrNullable<NoInfer<T>>, R>,
  ): Expr<Nullable<T>, L | R>;
}
export const nullif: Nullif =
  // SAFETY: the implementation takes the operands `Nullif`'s overloads accept; its result is the left operand's type, nullable.
  ((left: AnyExpr, right: unknown) =>
    make(raw("NULLIF(", left.node, ", ", operand(left, right), ")"), nullable(left.schema))) as any;

/**
 * The largest argument, ignoring NULLs: NULL only when all are. Postgres
 * `GREATEST`; on SQLite, whose scalar `max` is NULL when any argument is,
 * each argument is first coalesced with the others.
 */
export const greatest = <T, L extends string, const Rest extends SameTypeArgs<T>>(
  first: Expr<T, L>,
  ...rest: Rest
): Expr<AnyNonNull<Rest> extends true ? NonNull<T> : T, L | ArgTables<Rest>> =>
  // SAFETY: `extreme` keeps the first argument's type, non-null when an argument is, as the
  // signature states.
  extreme("GREATEST", "max", first, rest) as any;

/** The smallest argument, ignoring NULLs: NULL only when all are. See `greatest`. */
export const least = <T, L extends string, const Rest extends SameTypeArgs<T>>(
  first: Expr<T, L>,
  ...rest: Rest
): Expr<AnyNonNull<Rest> extends true ? NonNull<T> : T, L | ArgTables<Rest>> =>
  // SAFETY: `extreme` keeps the first argument's type, non-null when an argument is, as the
  // signature states.
  extreme("LEAST", "min", first, rest) as any;

const list = (nodes: ReadonlyArray<Node>): globalThis.Array<string | Node> =>
  nodes.flatMap((node, index) => (index === 0 ? [node] : [", ", node]));

const extreme = (
  pg: string,
  sqlite: string,
  first: AnyExpr,
  rest: ReadonlyArray<unknown>,
): AnyExpr => {
  const nodes = [first.node, ...rest.map((value) => operand(first, value))];
  const sqliteNode =
    nodes.length === 1
      ? first.node
      : raw(
          `${sqlite}(`,
          ...list(
            nodes.map((node, index) =>
              raw(
                "COALESCE(",
                ...list([node, ...nodes.filter((_, innerIndex) => innerIndex !== index)]),
                ")",
              ),
            ),
          ),
          ")",
        );
  return {
    ...make(
      variant({ postgres: raw(`${pg}(`, ...list(nodes), ")"), sqlite: sqliteNode }),
      firstNonNull(first, rest),
    ),
    ...definedKeys({ bind: first.bind }),
  };
};

/** A value that is not an expression, given a SQL type so Postgres can infer it. */
const literalValue = (value: unknown): AnyExpr => {
  if (isExpr(value)) return value;
  if (Option.isOption(value))
    return Option.match(value, {
      onNone: () => make(raw("NULL"), nullable(Schema.Unknown)),
      onSome: (innerValue) => {
        const anyExpr = literalValue(innerValue);
        return { ...anyExpr, schema: nullable(anyExpr.schema) };
      },
    });
  const typed = (schema: AnyCodec, pgType: string) => {
    const paramNode = param(value, schema);
    return make(
      variant({ postgres: raw("CAST(", paramNode, ` AS ${pgType})`), sqlite: paramNode }),
      schema,
    );
  };
  switch (typeof value) {
    case "string":
      return typed(Schema.String, "text");
    case "boolean":
      return make(
        variant({
          postgres: raw(param(value, Schema.Boolean), "::boolean"),
          sqlite: raw(value ? "1" : "0"),
        }),
        Schema.Union([Schema.Boolean, orBigInt(Schema.BooleanFromBit)]),
      );
    case "number":
      return Number.isInteger(value)
        ? typed(SqlNumber, "bigint")
        : typed(SqlNumber, "double precision");
    case "bigint":
      return typed(Schema.Union([Schema.BigInt, BigIntFromInt, Schema.BigIntFromString]), "bigint");
    default:
      throw new DeclarationError({
        message: `A CASE result must be an expression, a string, number, boolean, bigint or Option; got ${typeof value}`,
      });
  }
};

/** A CASE result: an expression, or a plain value of the same type. */
type CaseValue<T> = Expr<T, string> | T;
type ValueTables<V> = V extends Expr<any, infer L> ? L : never;
type ValueType<V> = V extends Expr<infer U, any> ? U : V;

/**
 * A `CASE` expression with no `ELSE` yet: NULL when no branch matches. Add
 * branches with `when`, finish with `else`.
 */
export interface Case<out T, out Tables extends string> extends Expr<Nullable<T>, Tables> {
  readonly when: <L extends string, const V extends CaseValue<OrNullable<NoInfer<T>>>>(
    condition: Predicate<L>,
    then: V,
  ) => Case<T, Tables | L | ValueTables<V>>;
  readonly else: <const V extends CaseValue<OrNullable<NoInfer<T>>>>(
    value: V,
  ) => Expr<Normalize<T | ValueType<V>>, Tables | ValueTables<V>>;
}

/** A simple `CASE subject WHEN value THEN ...` with no `ELSE` yet. */
export interface SimpleCase<S, out T, out Tables extends string> extends Expr<Nullable<T>, Tables> {
  readonly when: <const V extends CaseValue<OrNullable<NoInfer<T>>>>(
    value: Operand<S, string>,
    then: V,
  ) => SimpleCase<S, T, Tables | ValueTables<V>>;
  readonly else: <const V extends CaseValue<OrNullable<NoInfer<T>>>>(
    value: V,
  ) => Expr<Normalize<T | ValueType<V>>, Tables | ValueTables<V>>;
}

interface CaseState {
  readonly subject: Option.Option<AnyExpr>;
  readonly branches: ReadonlyArray<{ readonly when: unknown; readonly result: unknown }>;
}

/**
 * The schema the CASE decodes with: the first expression branch's, or else
 * that of the first plain value. Plain values are then bound with it, so
 * Postgres sees one result type.
 */
const caseTyping = (values: ReadonlyArray<unknown>): Option.Option<AnyExpr> =>
  Option.orElse(Array.findFirst(values, isExpr), () =>
    Option.map(
      Array.findFirst(values, (value) => !(Option.isOption(value) && Option.isNone(value))),
      literalValue,
    ),
  );

const caseValue = (typing: Option.Option<AnyExpr>, value: unknown): Node => {
  if (isExpr(value)) return value.node;
  if (Option.isOption(value))
    return Option.match(value, {
      onNone: () => raw("NULL"),
      onSome: (innerValue) => caseValue(typing, innerValue),
    });
  return Option.match(typing, {
    onNone: () => literalValue(value).node,
    onSome: (anyExpr) => bindTo(anyExpr, value),
  });
};

/** A CASE result may be NULL when a branch's value may be. */
const mayBeNull = (value: unknown): boolean =>
  isExpr(value) ? isNullable(value.schema) : Option.isOption(value);

const renderCase = (caseState: CaseState, otherwise: Option.Option<unknown>) => {
  const values = [
    ...caseState.branches.map((branch) => branch.result),
    ...Option.toArray(otherwise),
  ];
  const typing = caseTyping(values);
  // A typing taken from a plain value carries its own cast, so bind the others the same way.
  const typed = values.some(isExpr) ? typing : Option.none();
  const parts: globalThis.Array<string | Node> = ["(CASE"];
  if (Option.isSome(caseState.subject)) parts.push(" ", caseState.subject.value.node);
  Array.forEach(caseState.branches, (branch) => {
    parts.push(
      " WHEN ",
      Option.match(caseState.subject, {
        // SAFETY: without a subject, every `when` is a condition expression.
        onNone: () => (branch.when as AnyExpr).node,
        onSome: (subject) => operand(subject, branch.when),
      }),
      " THEN ",
      caseValue(typed, branch.result),
    );
  });
  if (Option.isSome(otherwise)) parts.push(" ELSE ", caseValue(typed, otherwise.value));
  parts.push(" END)");
  const schema = nonNull(
    Option.match(typing, { onNone: () => Schema.Unknown, onSome: (anyExpr) => anyExpr.schema }),
  );
  return make(
    raw(...parts),
    Option.isNone(otherwise) || values.some(mayBeNull) ? nullable(schema) : schema,
  );
};

const caseExpr = (caseState: CaseState): any => ({
  ...renderCase(caseState, Option.none()),
  when: (when: unknown, then: unknown) =>
    caseExpr({
      subject: caseState.subject,
      branches: [...caseState.branches, { when, result: then }],
    }),
  else: (value: unknown) => renderCase(caseState, Option.some(value)),
});

/**
 * A searched `CASE`: the first branch whose condition holds.
 *
 *     caseWhen(gte(posts.views, 100), "hot")
 *       .when(gte(posts.views, 10), "warm")
 *       .else("cold")                       // Expr<string, "posts">
 *
 * Results are expressions or plain values of one type. Without `else`, the
 * result is NULL when no branch matches.
 */
export const caseWhen = <L extends string, const V>(
  condition: Predicate<L>,
  then: V,
): Case<
  ValueType<V> extends infer U
    ? U extends string
      ? string
      : U extends number
        ? number
        : U extends boolean
          ? boolean
          : U
    : never,
  L | ValueTables<V>
> => caseExpr({ subject: Option.none(), branches: [{ when: condition, result: then }] });

/** The start of a simple `CASE`: its first branch. */
interface CaseOf<S, L extends string> {
  readonly when: <const V>(
    value: Operand<S, string>,
    then: V,
  ) => SimpleCase<
    S,
    ValueType<V> extends infer U
      ? U extends string
        ? string
        : U extends number
          ? number
          : U extends boolean
            ? boolean
            : U
      : never,
    L | ValueTables<V>
  >;
}

/**
 * A simple `CASE`: compares `subject` with each branch's value.
 *
 *     caseOf(posts.status)
 *       .when("draft", 0)
 *       .when("published", 1)
 *       .else(2)                            // Expr<number, "posts">
 */
export const caseOf = <S, L extends string>(subject: Expr<S, L>): CaseOf<S, L> => ({
  when: (value: unknown, then: unknown) =>
    caseExpr({ subject: Option.some(subject), branches: [{ when: value, result: then }] }),
});

/**
 * Gives the view column that `expr` defines its SQL name, whatever its key or
 * the view's `naming`:
 *
 *     View.make("book_view", (q) =>
 *       q.select({ id: books.id, textHigh: named(max(books.text), "text_high") }).from(books))
 *
 * Only views read it. Elsewhere, rows and subqueries name columns by key.
 */
export const named = <E extends AnyExpr>(expr: E, name: string): E => ({
  ...expr,
  columnName: name,
});

/** A column type to `cast` to: a column builder of the database's dialect. */
export interface CastTarget<out T> {
  readonly schema: Schema.Codec<T, any, never, never>;
  readonly config: { readonly sqlType: string };
}

/**
 * `CAST(e AS type)`, where the type is a column builder of the dialect, e.g.
 * `cast(posts.views, Pg.Column.text())`. NULL stays NULL.
 */
export const cast = <T, L extends string, U>(
  expr: Expr<T, L>,
  to: CastTarget<U>,
): Expr<NullableIf<T, U>, L> =>
  make(
    raw("CAST(", expr.node, ` AS ${to.config.sqlType})`),
    nullableIf(nonNull(to.schema), expr.schema),
  );

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/**
 * The marker a window function's result carries among its tables: a query
 * accepts it in its selection and ORDER BY only, so a window function in
 * WHERE, GROUP BY, HAVING, a join condition or RETURNING is a type error.
 */
export type WindowMarker = "(window function)";

/** A frame boundary. Offsets are whole numbers of rows (or groups, or of the ORDER BY value for `range`). */
export type FrameBound =
  | "unboundedPreceding"
  | "currentRow"
  | "unboundedFollowing"
  | { readonly preceding: number }
  | { readonly following: number };

/**
 * A window frame: the rows of the partition the function sees, from `start`
 * to `end` (the current row by default), counted in rows, peer groups, or
 * by the ORDER BY value.
 *
 *     { rows: ["unboundedPreceding", "currentRow"] }   // running total
 *     { rows: [{ preceding: 2 }, { following: 2 }] }   // moving window of 5
 */
export type Frame = (
  | { readonly rows: readonly [start: FrameBound, end?: FrameBound] }
  | { readonly range: readonly [start: FrameBound, end?: FrameBound] }
  | { readonly groups: readonly [start: FrameBound, end?: FrameBound] }
) & {
  /**
   * Rows of the frame to leave out (`EXCLUDE ...`): the current row, its
   * peer group (it and the rows that sort equal to it), or its peers but
   * not itself (`ties`). None by default.
   */
  readonly exclude?: "currentRow" | "group" | "ties" | "noOthers";
};

/** `OVER (PARTITION BY ... ORDER BY ... frame)`. Every part is optional. */
export interface WindowSpec<L extends string = never> {
  readonly partitionBy?: ReadonlyArray<Expr<unknown, L>>;
  readonly orderBy?: ReadonlyArray<OrderTerm<L> | Expr<unknown, L>>;
  readonly frame?: Frame;
}

/** A window's own expressions can't be window functions. */
type NoNestedWindow<L extends string> = [Extract<L, WindowMarker>] extends [never]
  ? unknown
  : { readonly "A window function can't be used in a window's PARTITION BY or ORDER BY": never };

/** Nor can an aggregate's FILTER or ORDER BY. */
type NoWindowInAggregate<L extends string> = [Extract<L, WindowMarker>] extends [never]
  ? unknown
  : { readonly "A window function can't be used in an aggregate": never };

/**
 * Applies a window: `.over({ partitionBy, orderBy, frame })`. The result is
 * `NoInfer`, so that inside `select({...})` the window's tables are inferred
 * from `spec`, not from the selection's expected type. A ranking function or
 * an aggregate is never NULL because of an outer join, like an aggregate.
 */
export type Over<T, Tables extends string> = <L extends string = never>(
  spec?: WindowSpec<L> & NoNestedWindow<L>,
) => NoInfer<Aggregate<T, Tables | L | WindowMarker>>;

/** `.over(...)` of a function returning a row's value (`lag`, `nthValue`...). */
export type ValueOver<T, Tables extends string> = <L extends string = never>(
  spec?: WindowSpec<L> & NoNestedWindow<L>,
) => NoInfer<Expr<T, Tables | L | WindowMarker>>;

/**
 * `.over(...)` of `firstValue` and `lastValue`: the default frame always
 * holds the current row, but an explicit `frame` may be empty, giving NULL.
 */
export interface FrameValueOver<T, Tables extends string> {
  <L extends string = never>(
    spec?: WindowSpec<L> & { readonly frame?: undefined } & NoNestedWindow<L>,
  ): NoInfer<Expr<T, Tables | L | WindowMarker>>;
  <L extends string = never>(
    spec: WindowSpec<L> & NoNestedWindow<L>,
  ): NoInfer<Expr<Nullable<T>, Tables | L | WindowMarker>>;
}

/**
 * An aggregate that can also be a window function: `sum(x).over({ ... })`.
 * `.filter(where)` aggregates only the rows matching `where`
 * (`FILTER (WHERE ...)`), and can be windowed in turn.
 */
export interface Windowable<out T, out Tables extends string = never> extends Aggregate<T, Tables> {
  readonly over: Over<T, Tables>;
  readonly filter: <P extends string = never>(
    where: Predicate<P> & NoWindowInAggregate<P>,
  ) => NoInfer<Windowable<T, Tables | P>>;
}

/**
 * An aggregate that takes `.filter(where)` but no window: a DISTINCT or an
 * ordered aggregate.
 */
export interface FilterableAggregate<out T, out Tables extends string = never> extends Aggregate<
  T,
  Tables
> {
  readonly filter: <P extends string = never>(
    where: Predicate<P> & NoWindowInAggregate<P>,
  ) => NoInfer<FilterableAggregate<T, Tables | P>>;
}

const frameBound = (other: FrameBound): string => {
  if (isString(other))
    return other === "unboundedPreceding"
      ? "UNBOUNDED PRECEDING"
      : other === "unboundedFollowing"
        ? "UNBOUNDED FOLLOWING"
        : "CURRENT ROW";
  const preceding = "preceding" in other ? other.preceding : other.following;
  if (!Number.isSafeInteger(preceding) || preceding < 0)
    throw new DeclarationError({
      message: `A frame offset must be a whole number of at least 0, not ${preceding}`,
    });
  return `${preceding} ${"preceding" in other ? "PRECEDING" : "FOLLOWING"}`;
};

const frameSql = (frame: Frame): string => {
  const [unit, [start, end]] =
    "rows" in frame
      ? (["ROWS", frame.rows] as const)
      : "range" in frame
        ? (["RANGE", frame.range] as const)
        : (["GROUPS", frame.groups] as const);
  const exclude =
    frame.exclude === undefined
      ? ""
      : ` EXCLUDE ${{ currentRow: "CURRENT ROW", group: "GROUP", ties: "TIES", noOthers: "NO OTHERS" }[frame.exclude]}`;
  return `${unit} BETWEEN ${frameBound(start)} AND ${frameBound(end ?? "currentRow")}${exclude}`;
};

const orderNode = (options: OrderTerm<string> | AnyExpr): Node =>
  isTagged(options, "OrderTerm") ? raw(options.expr.node, orderSuffix(options)) : raw(options.node);

const joinNodes = (nodes: ReadonlyArray<Node>): globalThis.Array<string | Node> =>
  nodes.flatMap((node, index) => (index === 0 ? [node] : [", ", node]));

/** `fn OVER (...)`. */
export const overNode = (fn: Node, spec: WindowSpec<string> = {}): Node => {
  const parts: globalThis.Array<string | Node> = [];
  const gap = () => (parts.length ? [" "] : []);
  if (spec.partitionBy?.length)
    parts.push("PARTITION BY ", ...joinNodes(spec.partitionBy.map((expr) => expr.node)));
  if (spec.orderBy?.length)
    parts.push(...gap(), "ORDER BY ", ...joinNodes(spec.orderBy.map(orderNode)));
  if (spec.frame) parts.push(...gap(), frameSql(spec.frame));
  return raw(fn, " OVER (", ...parts, ")");
};

/** A function that is only valid with a window: `rowNumber().over({ ... })`. */
export interface WindowFunction<out T, out Tables extends string = never> {
  readonly over: Over<T, Tables>;
}

/** A window function returning a row's value: `lag(e).over({ ... })`. */
export interface ValueWindowFunction<out T, out Tables extends string = never> {
  readonly over: ValueOver<T, Tables>;
}

/** `firstValue(e)` or `lastValue(e)`, before its window. */
export interface FrameValueWindowFunction<out T, out Tables extends string = never> {
  readonly over: FrameValueOver<T, Tables>;
}

/** @internal A window function before its `OVER` clause. */
export interface Windowed<T, Tables extends string> {
  readonly over: (spec?: WindowSpec<string>) => Expr<T, Tables>;
}

/**
 * @internal A window function over `node`: its result decodes with
 * `schema`, and becomes NULL with an outer-joined table when `propagatesNull`.
 * `selectNode` is the same call over its argument's `selectNode` (a `jsonb`
 * argument is selected as text), when that differs.
 */
export const windowFunction = <T, Tables extends string>(
  node: Node,
  schema: AnyCodec | ((spec?: WindowSpec<string>) => AnyCodec),
  propagatesNull = false,
  selectNode?: Node,
): Windowed<T, Tables> => ({
  over: (spec) => ({
    ...make<T, Tables>(
      overNode(node, spec),
      Schema.isSchema(schema) ? schema : schema(spec),
      propagatesNull,
    ),
    ...definedKeys({ selectNode: selectNode && overNode(selectNode, spec) }),
  }),
});

/** `call FILTER (WHERE a AND b ...)`, or `call` when there are no filters. */
const filtered = (call: Node, filters: ReadonlyArray<Node>): Node =>
  Array.isReadonlyArrayEmpty(filters)
    ? call
    : raw(
        call,
        " FILTER (WHERE ",
        ...filters.flatMap((filter, index) => (index === 0 ? [filter] : [" AND ", filter])),
        ")",
      );

/**
 * @internal An aggregate over `call`, decoded with `schema`: windowable,
 * and filterable (filters AND together).
 */
export const aggregate = <T, Tables extends string>(
  call: Node,
  schema: AnyCodec,
  filters: ReadonlyArray<Node> = [],
): Windowable<T, Tables> => {
  const node = filtered(call, filters);
  return {
    // SAFETY: `make` builds the aggregate's expression with the declared `T` and `Tables`.
    ...(make<T, Tables>(node, schema, false) as Aggregate<T, Tables>),
    // SAFETY: `over` makes the same expression as a window function, as `Over` states.
    over: ((spec?: WindowSpec<string>) => make(overNode(node, spec), schema, false)) as Over<
      T,
      Tables
    >,
    // SAFETY: `filter` makes the same aggregate with one more filter, as `Windowable` states.
    filter: ((where: AnyExpr) => aggregate(call, schema, [...filters, where.node])) as Windowable<
      T,
      Tables
    >["filter"],
  };
};

/**
 * @internal An aggregate that can't be a window function (DISTINCT, or
 * with its own ORDER BY), but can be filtered.
 */
export const filterableAggregate = <T, Tables extends string>(
  call: Node,
  schema: AnyCodec,
  filters: ReadonlyArray<Node> = [],
): FilterableAggregate<T, Tables> => ({
  // SAFETY: `make` builds the aggregate's expression with the declared `T` and `Tables`.
  ...(make<T, Tables>(filtered(call, filters), schema, false) as Aggregate<T, Tables>),
  // SAFETY: `filter` makes the same aggregate with one more filter, as `FilterableAggregate`
  // states.
  filter: ((where: AnyExpr) =>
    filterableAggregate(call, schema, [...filters, where.node])) as FilterableAggregate<
    T,
    Tables
  >["filter"],
});

export function count(): Windowable<number>;
export function count<L extends string>(e: Expr<unknown, L>): Windowable<number, L>;
export function count(anyExpr?: AnyExpr): Windowable<number, string> {
  return aggregate(anyExpr ? raw("count(", anyExpr.node, ")") : raw("count(*)"), SqlNumber);
}

export const countDistinct = <L extends string>(
  expr: Expr<unknown, L>,
): FilterableAggregate<number, L> =>
  filterableAggregate(raw("count(DISTINCT ", expr.node, ")"), SqlNumber);

/** `sum`, `avg`, `min`, `max` are NULL (`Option.none()`) over an empty set. */
export const sum = <L extends string>(
  expr: Expr<OrNullable<number>, L>,
): Windowable<Nullable<number>, L> => aggregate(raw("sum(", expr.node, ")"), nullable(SqlNumber));
export const avg = <L extends string>(
  expr: Expr<OrNullable<number>, L>,
): Windowable<Nullable<number>, L> => aggregate(raw("avg(", expr.node, ")"), nullable(SqlNumber));
export const min = <T, L extends string>(expr: Expr<T, L>): Windowable<Nullable<T>, L> =>
  aggregate(raw("min(", expr.node, ")"), nullable(expr.schema));
export const max = <T, L extends string>(expr: Expr<T, L>): Windowable<Nullable<T>, L> =>
  aggregate(raw("max(", expr.node, ")"), nullable(expr.schema));
export const sumDistinct = <L extends string>(
  expr: Expr<OrNullable<number>, L>,
): FilterableAggregate<Nullable<number>, L> =>
  filterableAggregate(raw("sum(DISTINCT ", expr.node, ")"), nullable(SqlNumber));
export const avgDistinct = <L extends string>(
  expr: Expr<OrNullable<number>, L>,
): FilterableAggregate<Nullable<number>, L> =>
  filterableAggregate(raw("avg(DISTINCT ", expr.node, ")"), nullable(SqlNumber));

/** Options of an ordered aggregate: the order it reads its rows in. */
export interface AggregateOrder<L extends string> {
  readonly orderBy: ReadonlyArray<OrderTerm<L> | Expr<unknown, L>>;
}

/** @internal ` ORDER BY ...` inside an aggregate call. */
export const aggregateOrder = (options?: AggregateOrder<string>): globalThis.Array<string | Node> =>
  options?.orderBy.length
    ? [
        " ORDER BY ",
        ...options.orderBy.flatMap((value, index) =>
          index === 0 ? [orderNode(value)] : [", ", orderNode(value)],
        ),
      ]
    : [];

/**
 * `string_agg(e, separator)`: the group's non-null strings joined by
 * `separator`, or NULL when there are none. With `{ orderBy }` the strings
 * are joined in that order; such an aggregate can't also be windowed.
 *
 *     stringAgg(tags.name, ", ", { orderBy: [asc(tags.name)] })
 */
export function stringAgg<L extends string, O extends string = never>(
  e: Expr<OrNullable<string>, L>,
  separator: string,
  options: AggregateOrder<O> & NoWindowInAggregate<O>,
): NoInfer<FilterableAggregate<Nullable<string>, L | O>>;
export function stringAgg<L extends string>(
  e: Expr<OrNullable<string>, L>,
  separator: string,
): Windowable<Nullable<string>, L>;
export function stringAgg(
  anyExpr: AnyExpr,
  separator: string,
  options?: AggregateOrder<string>,
): Windowable<Nullable<string>, string> | FilterableAggregate<Nullable<string>, string> {
  const call = raw(
    "string_agg(",
    anyExpr.node,
    ", ",
    param(separator, Schema.String),
    ...aggregateOrder(options),
    ")",
  );
  const schema = nullable(Schema.String);
  return options ? filterableAggregate(call, schema) : aggregate(call, schema);
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

export interface OrderTerm<out Tables extends string = never> {
  readonly _tag: "OrderTerm";
  readonly expr: Expr<unknown, Tables>;
  readonly direction: "ASC" | "DESC";
  /** Where NULLs sort. By default they sort as larger than any value on Postgres, smaller on SQLite. */
  readonly nulls?: "first" | "last";
}

export interface OrderOptions {
  readonly nulls?: "first" | "last";
}

export const asc = <L extends string>(
  expr: Expr<unknown, L>,
  options?: OrderOptions,
): OrderTerm<L> => ({
  _tag: "OrderTerm",
  expr,
  direction: "ASC",
  ...definedKeys({ nulls: options?.nulls }),
});
export const desc = <L extends string>(
  expr: Expr<unknown, L>,
  options?: OrderOptions,
): OrderTerm<L> => ({
  _tag: "OrderTerm",
  expr,
  direction: "DESC",
  ...definedKeys({ nulls: options?.nulls }),
});

/** ` ASC`, ` DESC NULLS LAST`...: the SQL after an ordering expression. */
export const orderSuffix = (options: {
  readonly direction: "ASC" | "DESC";
  readonly nulls?: "first" | "last";
}): string =>
  ` ${options.direction}${options.nulls === undefined ? "" : options.nulls === "first" ? " NULLS FIRST" : " NULLS LAST"}`;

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

/** An expression is inlined, a subquery parenthesized, a table named, anything else bound as a parameter. */
const chunk = (value: unknown): Node =>
  // SAFETY: a value carrying `Statement.SegmentTypeId` is an `effect/sql` segment.
  isExpr(value)
    ? value.node
    : isSubquery(value)
      ? parenthesized(value)
      : isTable(value)
        ? tableRef(value)
        : Statement.isFragment(value)
          ? fragment(value)
          : hasProperty(value, Statement.SegmentTypeId)
            ? fragment(Statement.fragment([value as Statement.Segment]))
            : param(value, Schema.Unknown);

/**
 * Raw SQL with typed interpolation, in the spirit of Drizzle's `sql` tag.
 *
 * Interpolated expressions are inlined, subqueries are inlined in
 * parentheses, a table or view becomes its quoted, schema-qualified name (an
 * alias, its own name: `FROM ${posts} AS ${p}`), `effect/sql` fragments (such as `` sql`…` `` from an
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
} =
  // SAFETY: the tag and its helpers build the expressions the declared signatures state; the
  // interpolated tables are a type-level record.
  Object.assign(
    <const Args extends ReadonlyArray<unknown>>(
      strings: TemplateStringsArray,
      ...args: Args
    ): SqlExpr<unknown, InterpolatedTables<Args>> => {
      const parts: globalThis.Array<string | Node> = [];
      strings.forEach((text, index) => {
        parts.push(text);
        if (index < args.length) parts.push(chunk(args[index]));
      });
      return sqlExpr(raw(...parts));
    },
    {
      raw: (text: string) => sqlExpr<never>(raw(text)),
      identifier: (name: string) => sqlExpr<never>(identifier(name)),
      join: (chunks: ReadonlyArray<unknown>, separator: AnyExpr | string = "") => {
        const sep: string | Node = isString(separator) ? separator : separator.node;
        const parts: globalThis.Array<string | Node> = [];
        chunks.forEach((current, index) => {
          if (index > 0) parts.push(sep);
          parts.push(chunk(current));
        });
        return sqlExpr(raw(...parts));
      },
      empty: () => sqlExpr<never>(raw()),
    },
  ) as any;
