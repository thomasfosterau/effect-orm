/**
 * Paging over a sorted query, two ways.
 *
 * By offset, with the total in the same query:
 *
 *     const rows = yield* db
 *       .select({ id: articles.id, title: articles.title, ...Page.total })
 *       .from(articles)
 *       .orderBy(...order)
 *       .limit(limit)
 *       .offset(offset);
 *     const page = Page.offset(rows, toArticle); // { items, total }
 *
 * By keyset, which seeks to the row after the last one seen, so a deep page
 * costs what the first does and rows written meanwhile shift nothing:
 *
 *     const keyset = Page.keyset(order);
 *     const after = cursor === undefined ? undefined : yield* keyset.after(cursor);
 *     const rows = yield* db
 *       .select({ id: articles.id, title: articles.title, cursor: keyset.key })
 *       .from(articles)
 *       .where(after)
 *       .orderBy(...keyset.orderBy)
 *       .limit(limit);
 *     const next = Option.map(Array.last(rows), (row) => keyset.cursor(row.cursor));
 */
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Expr from "@thomasfosterau/effect-orm/Expr";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hash from "effect/Hash";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type { OrderTerm } from "./Sort.ts";

// ---------------------------------------------------------------------------
// By offset
// ---------------------------------------------------------------------------

const TOTAL = "pageTotal";

/**
 * `count(*) OVER ()`, to spread into a selection: every row then carries the
 * number of rows the query matches before its `LIMIT` and `OFFSET`.
 */
export const total = { [TOTAL]: Expr.count().over() } as const;

export interface OffsetPage<A> {
  readonly items: ReadonlyArray<A>;
  /** The rows on every page. 0 when this page is empty, as no row then carries it. */
  readonly total: number;
}

/** A page from the rows of a query that selected `total`. */
export const offset = <Row extends { readonly [TOTAL]: number }, A>(
  rows: ReadonlyArray<Row>,
  toItem: (row: Row) => A,
): OffsetPage<A> => ({
  items: Array.map(rows, toItem),
  total: Option.match(Array.head(rows), { onNone: () => 0, onSome: (row) => row[TOTAL] }),
});

/**
 * The fields of an endpoint's `limit` and `offset`: `limit` from 1 to
 * `maxLimit`, or `defaultLimit` when left out, and `offset` from 0.
 */
export const offsetFields = (options: {
  readonly maxLimit: number;
  readonly defaultLimit: number;
}) => ({
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: options.maxLimit })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(options.defaultLimit)),
  ),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
  ),
});

// ---------------------------------------------------------------------------
// By keyset
// ---------------------------------------------------------------------------

/** A cursor that wasn't made by `cursor` for the same order. */
export class InvalidCursorError extends Schema.TaggedError<InvalidCursorError>(
  "effect-orm-model/InvalidCursorError",
)("InvalidCursorError", {}) {
  override get message(): string {
    return "The cursor is not one for this list and order";
  }
}

/** The values a row sorts by. Select them as `keyset.key`; only `cursor` reads them. */
export type Key = Readonly<Record<string, unknown>>;

export interface Keyset<L extends string> {
  /** The values a row sorts by, to select under a name of your own. */
  readonly key: Readonly<Record<string, Expr.Expr<unknown, L>>>;
  /** The order, with where NULLs go spelled out. */
  readonly orderBy: Array.NonEmptyReadonlyArray<Expr.OrderTerm<L>>;
  /** An opaque, URL-safe cursor for a selected `key`. It is encoded, not signed. */
  readonly cursor: (key: Key) => string;
  /** The condition for the rows after the one a cursor was made from. */
  readonly after: (cursor: string) => Effect.Effect<Expr.Expr<boolean, L>, InvalidCursorError>;
}

const keyOf = (index: number) => `k${index}`;

/** One term of the order, with how its value travels in a cursor. */
interface Term {
  readonly expr: Expr.AnyExpr;
  readonly descending: boolean;
  /** Where its NULLs go, when it has any. */
  readonly nulls: Option.Option<"first" | "last">;
  readonly selected: Expr.AnyExpr;
  /** A value read from a cursor, to compare `expr` with. */
  readonly bind: (value: unknown) => Expr.AnyExpr;
}

const instantIds = HashSet.make(
  "effect/schema/DateTimeUtc",
  "effect/schema/DateTimeZoned",
  "effect/schema/Date",
);

const isInstant = (ast: SchemaAST.AST): boolean => {
  if (SchemaAST.isUnion(ast)) return Array.every(ast.types, isInstant);
  const representation = ast.annotations?.["representation"];
  return (
    Predicate.hasProperty(representation, "id") &&
    Predicate.isString(representation.id) &&
    HashSet.has(instantIds, representation.id)
  );
};

const castNode = (node: Expr.Node, type: string): Expr.Node =>
  Expr.raw("CAST(", node, ` AS ${type})`);

/**
 * How a term's value travels. A date and time travels as the database's own
 * text: Postgres keeps microseconds, which a decoded value rounds off, and a
 * page would then repeat or miss the rows of the same millisecond.
 */
const travel = (expr: Expr.AnyExpr): Pick<Term, "selected" | "bind"> => {
  const inner = Expr.nonNull(expr.schema);
  if (!isInstant(SchemaAST.toType(inner.ast)))
    return { selected: expr, bind: (value) => Expr.make(Expr.bindTo(expr, value), inner) };
  const sqliteType = SchemaAST.isString(SchemaAST.toEncoded(inner.ast)) ? "TEXT" : "INTEGER";
  return {
    selected: Expr.make(
      castNode(expr.node, "text"),
      Expr.isNullable(expr.schema) ? Expr.nullable(Schema.String) : Schema.String,
    ),
    bind: (value) => {
      const text = Expr.param(value, Schema.String);
      return Expr.make(
        Expr.variant({
          postgres: castNode(text, "timestamp with time zone"),
          sqlite: castNode(text, sqliteType),
        }),
        inner,
      );
    },
  };
};

/** Postgres's default: NULLs sort as if larger than every value. */
const defaultNulls = (descending: boolean) => (descending ? "first" : "last");

const termOf = (term: OrderTerm): Term => {
  const { expr, direction, nulls } = Expr.isExpr(term) ? Expr.asc(term) : term;
  const descending = direction === "DESC";
  return {
    expr,
    descending,
    nulls: Expr.isNullable(expr.schema)
      ? Option.some(nulls ?? defaultNulls(descending))
      : Option.none(),
    ...travel(expr),
  };
};

const orderTerm = ({ expr, descending, nulls }: Term): Expr.OrderTerm<string> => {
  const options = Option.match(nulls, { onNone: () => ({}), onSome: (at) => ({ nulls: at }) });
  return descending ? Expr.desc(expr, options) : Expr.asc(expr, options);
};

/** What the order is over, so that a cursor for another order is refused. */
const fingerprint = (terms: ReadonlyArray<Term>): number =>
  Hash.string(
    Array.map(terms, ({ expr, descending, nulls }) => {
      const { node } = expr;
      const name = Predicate.isTagged(node, "Column") ? `${node.table}.${node.name}` : node._tag;
      return `${name} ${descending} ${Option.getOrElse(nulls, () => "")}`;
    }).join(),
  );

type Condition = Expr.Predicate<string>;

/** The rows further along in one term. Past a NULL that sorts last there are none. */
const beyond = (
  { expr, descending, nulls, bind }: Term,
  value: Option.Option<unknown>,
): Option.Option<Condition> => {
  const nullsLast = Option.contains(nulls, "last");
  return Option.match(value, {
    onNone: () => (nullsLast ? Option.none() : Option.some(Expr.isNotNull(expr))),
    onSome: (reached) => {
      const bound = bind(reached);
      const further = descending ? Expr.lt(expr, bound) : Expr.gt(expr, bound);
      return Option.some(nullsLast ? Expr.or(further, Expr.isNull(expr)) : further);
    },
  });
};

const same = ({ expr, bind }: Term, value: Option.Option<unknown>): Condition =>
  Option.match(value, {
    onNone: () => Expr.isNull(expr),
    onSome: (reached) => Expr.eq(expr, bind(reached)),
  });

/** A term and the value the last row had for it, none for NULL. */
type Reached = readonly [term: Term, value: Option.Option<unknown>];

/**
 * The rows after `reached`. Terms all in one direction and never NULL compare
 * as one row value, which an index on them serves. Any other order is spelled
 * out: beyond in the first term, or equal there and beyond in the second, and
 * so on.
 */
const afterCondition = (reached: Array.NonEmptyReadonlyArray<Reached>): Condition => {
  const [[first, firstValue]] = reached;
  const uniform = Array.every(
    reached,
    ([term]) => Option.isNone(term.nulls) && term.descending === first.descending,
  );
  if (uniform) {
    const columns = Expr.sql.join(
      Array.map(reached, ([term]) => term.expr),
      ", ",
    );
    const values = Expr.sql.join(
      Array.getSomes(Array.map(reached, ([term, value]) => Option.map(value, term.bind))),
      ", ",
    );
    return Expr.sql`(${columns}) ${Expr.sql.raw(first.descending ? "<" : ">")} (${values})`.as(
      Schema.Boolean,
    );
  }
  const branches = Array.map(reached, ([term, value], index) =>
    Option.map(beyond(term, value), (condition) =>
      Expr.and(
        ...Array.map(Array.take(reached, index), ([earlier, reachedValue]) =>
          same(earlier, reachedValue),
        ),
        condition,
      ),
    ),
  );
  const any = Expr.or(...Array.getSomes(branches));
  if (Option.isSome(first.nulls) || Option.isNone(firstValue)) return any;
  // Implied by the branches, and the part an index on the first term can seek by.
  const bound = first.bind(firstValue.value);
  return Expr.and(
    first.descending ? Expr.lte(first.expr, bound) : Expr.gte(first.expr, bound),
    any,
  );
};

/**
 * Keyset paging over an order, such as `Sort`'s `order` gives: the key to
 * select, the order to sort by, a cursor from a row, and the condition for
 * the rows after it. The order must end in a unique column, or rows that tie
 * on it can be missed.
 *
 * NULLs sort as Postgres sorts them unless a term says (`asc(x, { nulls })`),
 * on SQLite too.
 */
export const keyset = <L extends string>(order: ReadonlyArray<OrderTerm<L>>): Keyset<L> => {
  if (!Array.isReadonlyArrayNonEmpty(order))
    throw new DeclarationError({ message: "Paging by keyset needs at least one term to order by" });
  const terms = Array.map(order, termOf);
  const print = fingerprint(terms);
  const Cursor = Schema.fromJsonString(
    Schema.toCodecJson(
      Schema.Struct({
        order: Schema.Literal(print),
        key: Schema.Struct(
          Record.fromEntries(
            Array.map(terms, ({ selected }, index) => [
              keyOf(index),
              Schema.toType(selected.schema),
            ]),
          ),
        ),
      }),
    ),
  );
  const encode = Schema.encodeSync(Cursor);
  const decode = Schema.decodeUnknownEffect(Cursor);
  const condition = (key: Key): Condition =>
    afterCondition(
      Array.map(terms, (term, index): Reached => {
        const value = key[keyOf(index)];
        return [term, Option.isOption(value) ? value : Option.some(value)];
      }),
    );
  // SAFETY: the key, the order and the condition read only the terms' own expressions, over `L`.
  return {
    key: Record.fromEntries(Array.map(terms, ({ selected }, index) => [keyOf(index), selected])),
    orderBy: Array.map(terms, orderTerm),
    cursor: (key: Key) => Base64Url.encode(encode({ order: print, key })),
    after: (cursor: string) =>
      Effect.fromResult(Base64Url.decodeString(cursor)).pipe(
        Effect.flatMap(decode),
        Effect.mapBoth({
          onFailure: () => new InvalidCursorError(),
          onSuccess: ({ key }) => condition(key),
        }),
      ),
  } as unknown as Keyset<L>;
};
