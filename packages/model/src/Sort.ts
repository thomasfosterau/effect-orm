/**
 * Sorting by field name, as a list endpoint's `?sort=` asks for it: which
 * fields a relation lets callers sort by, and the `ORDER BY` a request
 * becomes. It always ends in a unique column, so pages neither repeat nor
 * miss a row.
 *
 *     const articleSort = Sort.make(articles, { fallback: [desc(articles.publishedAt)] });
 *
 *     const order = yield* articleSort.order([{ field: "title", direction: "asc" }]);
 *     yield* db.select().from(articles).orderBy(...order);
 */
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Expr from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { members } from "./internal/members.ts";

/** One field a caller sorts by. */
export interface SortKey {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/** A term of an `ORDER BY` over the tables `L`; a bare expression is ascending. */
export type OrderTerm<L extends string = string> = Expr.OrderTerm<L> | Expr.Expr<unknown, L>;

/** A caller asked to sort by a field that isn't one of `allowed`. */
export class UnsupportedSortError extends Schema.TaggedError<UnsupportedSortError>(
  "effect-orm-model/UnsupportedSortError",
)("UnsupportedSortError", {
  field: Schema.String,
  allowed: Schema.Array(Schema.String),
}) {
  override get message(): string {
    const allowed = Array.isReadonlyArrayNonEmpty(this.allowed) ? this.allowed.join(", ") : "none";
    return `Can't sort by "${this.field}". Sortable fields: ${allowed}`;
  }
}

export interface Options<T extends Table.AnyTable> {
  /** Columns callers may not sort by, by key. */
  readonly hidden?: ReadonlyArray<keyof Table.Columns<T> & string>;
  /**
   * More fields, by the name callers use: a column under another name
   * (`{ updatedAt: articles.modified }`) or a computed expression.
   */
  readonly fields?: Readonly<Record<string, Expr.Expr<unknown, Table.Name<T>>>>;
  /** The order when a caller asks for none. */
  readonly fallback?: ReadonlyArray<OrderTerm<Table.Name<T>>>;
  /**
   * The unique, non-null column every order ends in. Defaults to the primary
   * key; a view, or a table with a composite key, has to name one.
   */
  readonly tiebreak?: Expr.Expr<unknown, Table.Name<T>>;
}

export interface Sort<L extends string> {
  /** What callers may sort by, by field name. */
  readonly fields: Readonly<Record<string, Expr.Expr<unknown, L>>>;
  /**
   * The `ORDER BY` for what a caller asked for, or the fallback when that is
   * empty. A field asked for twice counts once. The tiebreak goes last, in
   * the direction of the term before it, unless the order already has it.
   */
  readonly order: (
    sort?: ReadonlyArray<SortKey>,
  ) => Effect.Effect<Array.NonEmptyReadonlyArray<OrderTerm<L>>, UnsupportedSortError>;
}

/** Types with no useful order, though their values may decode to strings. */
const unorderedSqlTypes = HashSet.make("tsvector", "bytea", "blob", "json", "jsonb");

const orderedTags = HashSet.make(
  "String",
  "Number",
  "BigInt",
  "Boolean",
  "Literal",
  "Enum",
  "TemplateLiteral",
  "Declaration",
);

/**
 * Whether a decoded type has a useful order. A nullable one is judged by what
 * it holds. Arrays, objects and collections have none; a declaration without
 * parameters is a scalar (`DateTime`, `BigDecimal`).
 */
const isOrdered = (ast: SchemaAST.AST): boolean => {
  if (
    SchemaAST.isUnion(ast) ||
    (SchemaAST.isDeclaration(ast) && Array.isReadonlyArrayNonEmpty(ast.typeParameters))
  ) {
    const inner = members(ast);
    return Array.isReadonlyArrayNonEmpty(inner) && Array.every(inner, isOrdered);
  }
  if (SchemaAST.isSuspend(ast)) return isOrdered(ast.thunk());
  return HashSet.has(orderedTags, ast._tag);
};

const isSortable = ({ config, codec }: Table.AnyColumn): boolean =>
  !HashSet.has(unorderedSqlTypes, config.sqlType.toLowerCase()) &&
  isOrdered(SchemaAST.toType(codec.ast));

const expressionOf = <L extends string>(term: OrderTerm<L>): Expr.Expr<unknown, L> =>
  Expr.isExpr(term) ? term : term.expr;

const directed = <L extends string>(
  expr: Expr.Expr<unknown, L>,
  descending: boolean,
): Expr.OrderTerm<L> => (descending ? Expr.desc(expr) : Expr.asc(expr));

const isDescending = (term: OrderTerm): boolean => !Expr.isExpr(term) && term.direction === "DESC";

const tiebreakOf = (relation: Table.AnyTable): Expr.AnyExpr =>
  Option.getOrElse(Table.primaryKey(relation), () => {
    throw new DeclarationError({
      message: `Sorting "${Table.getName(relation)}" needs a tiebreak: it has no single primary key column`,
    });
  });

/**
 * Sorting over a table or view. Callers may sort by every column whose values
 * have a useful order (text, numbers, booleans, dates), less the `hidden`
 * ones, plus `fields`. Make it once, next to the relation.
 */
export const make = <T extends Table.AnyTable>(
  relation: T,
  options: Options<T> = {},
): Sort<Table.Name<T>> => {
  type L = Table.Name<T>;
  const columns: Readonly<Record<string, Table.AnyColumn>> = Table.getColumns(relation);
  const hidden = HashSet.fromIterable<string>(options.hidden ?? []);
  const derived: Readonly<Record<string, Expr.AnyExpr>> = Record.filter(
    columns,
    (column, key) => !HashSet.has(hidden, key) && isSortable(column),
  );
  // SAFETY: `derived` holds columns of `relation`, and the rest are typed over it.
  const fields = { ...derived, ...options.fields } as Readonly<
    Record<string, Expr.Expr<unknown, L>>
  >;
  // SAFETY: the primary key is a column of `relation`.
  const tiebreak = options.tiebreak ?? (tiebreakOf(relation) as Expr.Expr<unknown, L>);

  const close = (terms: ReadonlyArray<OrderTerm<L>>): Array.NonEmptyReadonlyArray<OrderTerm<L>> =>
    Array.isReadonlyArrayNonEmpty(terms)
      ? Array.some(terms, (term) => expressionOf(term).node === tiebreak.node)
        ? terms
        : Array.append(terms, directed(tiebreak, isDescending(Array.lastNonEmpty(terms))))
      : [Expr.asc(tiebreak)];

  const term = ({ field, direction }: SortKey) =>
    Object.hasOwn(fields, field)
      ? Option.map(Record.get(fields, field), (expr) => directed(expr, direction === "desc"))
      : Option.none();

  const requested = (sort: ReadonlyArray<SortKey>) =>
    Effect.forEach(
      Array.dedupeWith(sort, (self, that) => self.field === that.field),
      (key) =>
        Effect.fromOption(
          term(key),
          () =>
            new UnsupportedSortError({
              field: key.field,
              allowed: Array.sort(Record.keys(fields), Order.String),
            }),
        ),
      { concurrency: 1 },
    );

  return {
    fields,
    order: (sort = []) =>
      Array.isReadonlyArrayEmpty(sort)
        ? Effect.succeed(close(options.fallback ?? []))
        : Effect.map(requested(sort), close),
  };
};
