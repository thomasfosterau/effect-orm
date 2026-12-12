/**
 * The `?sort=` seam: a relation's sortable columns, derived from its column
 * codecs, and the `ORDER BY` a decoded sort list becomes, always closed on
 * `id` so a page window is total-ordered.
 *
 * @module Sort
 */
import * as Expr from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

/**
 * One decoded `?sort=` key: a public field name and its direction. The
 * structural shape every JSON:API sort decoder produces (`-name` becomes
 * `{ field: "name", direction: "desc" }`).
 */
export interface SortKey {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/**
 * An `ORDER BY` term over tables `L`: a directed term, or a bare expression
 * (ascending). What a select's `.orderBy()` spreads.
 */
export type OrderTerm<L extends string = string> = Expr.OrderTerm<L> | Expr.Expr<unknown, L>;

/** Public sort-field name to the expression it orders by. */
export type SortableColumns<L extends string = string> = Readonly<
  Record<string, Expr.Expr<unknown, L>>
>;

/** A relation {@link resolveSortOrder} can sort: a table or view with an `id` column. */
export type SortableRelation<L extends string = string> = Table.AnyTable & {
  readonly id: Expr.Expr<unknown, L>;
};

/**
 * A caller asked to sort by a field the resource does not expose. `allowed`
 * tells the caller what it could have asked for; a JSON:API boundary maps
 * the error to a 400 with `source: { parameter: "sort" }`.
 */
export class UnsupportedSortError extends Schema.TaggedError<UnsupportedSortError>()(
  "UnsupportedSortError",
  {
    field: Schema.String,
    allowed: Schema.Array(Schema.String),
  },
) {
  /** The stable machine-readable error code. */
  get code(): "unsupported.sort-field" {
    return "unsupported.sort-field";
  }

  override get message(): string {
    return `unsupported.sort-field: ${this.field}. Sortable fields: ${Arr.match(this.allowed, {
      onEmpty: () => "(none)",
      onNonEmpty: (allowed) => allowed.join(", "),
    })}`;
  }
}

/** How {@link sortableColumnsFor} treats a relation's columns. */
export interface SortableColumnsOptions {
  /** Column keys never published as sort fields. Default `["action", "timestamp"]`. */
  readonly internal?: ReadonlyArray<string>;
  /**
   * Public name to the column key it publishes. Applied after `internal`, so
   * an internal key can still be published under another name. Default
   * `{ updatedAt: "timestamp" }`.
   */
  readonly renamed?: Readonly<Record<string, string>>;
}

const DEFAULT_INTERNAL: ReadonlyArray<string> = ["action", "timestamp"];
const DEFAULT_RENAMED = { updatedAt: "timestamp" } satisfies Readonly<Record<string, string>>;

/** SQL types whose decoded value is a string or number but which have no useful order. */
const UNORDERED_SQL_TYPES: HashSet.HashSet<string> = HashSet.make(
  "tsvector",
  "bytea",
  "json",
  "jsonb",
);

/**
 * Whether a decoded type orders usefully: strings, numbers, bigints,
 * booleans, literals and enums, and dates (`Date`, `DateTime`), each
 * optionally nullable. Arrays (embeddings among them) and objects do not.
 */
const isOrderedType = (ast: SchemaAST.AST): boolean => {
  if (SchemaAST.isUnion(ast))
    return Arr.every(
      ast.types,
      (member) =>
        SchemaAST.isNull(member) || SchemaAST.isUndefined(member) || isOrderedType(member),
    );
  if (SchemaAST.isSuspend(ast)) return isOrderedType(ast.thunk());
  return (
    SchemaAST.isString(ast) ||
    SchemaAST.isNumber(ast) ||
    SchemaAST.isBigInt(ast) ||
    SchemaAST.isBoolean(ast) ||
    SchemaAST.isLiteral(ast) ||
    SchemaAST.isEnum(ast) ||
    SchemaAST.isTemplateLiteral(ast) ||
    SchemaAST.isDeclaration(ast)
  );
};

const isSortableColumn = (column: Table.AnyColumn): boolean =>
  !HashSet.has(UNORDERED_SQL_TYPES, column.config.sqlType) &&
  isOrderedType(SchemaAST.toType(column.codec.ast));

const deriveSortable = (
  relation: Table.AnyTable,
  options: SortableColumnsOptions,
): SortableColumns => {
  const internal = HashSet.fromIterable(options.internal ?? DEFAULT_INTERNAL);
  const columns: Readonly<Record<string, Table.AnyColumn>> = Table.getColumns(relation);
  const published = Arr.filter(
    R.toEntries(columns),
    ([key, column]) => !HashSet.has(internal, key) && isSortableColumn(column),
  );
  const renamed = Arr.flatMap(R.toEntries(options.renamed ?? DEFAULT_RENAMED), ([name, key]) =>
    Option.match(R.get(columns, key), {
      onNone: () => [],
      onSome: (column) => [[name, column] as const],
    }),
  );
  const entries: ReadonlyArray<readonly [string, Expr.AnyExpr]> = [...published, ...renamed];
  return R.fromEntries(entries);
};

/** Default-options derivations, per relation: a relation is a module-scope value. */
const derived = new WeakMap<object, SortableColumns>();

/**
 * The sortable field map for a table or view: every column whose decoded
 * type orders usefully, less the `internal` keys, plus the `renamed` ones.
 * A view's columns carry no SQL type, so a view column is judged by its
 * codec alone.
 */
export const sortableColumnsFor = <T extends Table.AnyTable>(
  relation: T,
  options?: SortableColumnsOptions,
): SortableColumns<Table.Name<T>> => {
  if (options !== undefined) return deriveSortable(relation, options);
  const cached = derived.get(relation);
  if (cached !== undefined) return cached;
  const map = deriveSortable(relation, {});
  derived.set(relation, map);
  return map;
};

const directed = <L extends string>(
  expr: Expr.Expr<unknown, L>,
  direction: "asc" | "desc",
): Expr.OrderTerm<L> => (direction === "desc" ? Expr.desc(expr) : Expr.asc(expr));

/** The expression a term orders by. */
const termExpr = (term: OrderTerm): Expr.Expr<unknown, string> =>
  Expr.isExpr(term) ? term : term.expr;

/**
 * Whether an ordering already ends in the relation's `id`, in any direction,
 * and so needs no tiebreak.
 */
const endsInId = (order: ReadonlyArray<OrderTerm>, id: Expr.Expr<unknown, string>): boolean => {
  const last = order.at(-1);
  return last !== undefined && termExpr(last).node === id.node;
};

/** The options {@link resolveSortOrder} takes. */
export interface ResolveSortOrderOptions<L extends string> {
  /** The relation sorted: the source of both the allow-list and the `id` tiebreak. */
  readonly view: SortableRelation<L>;
  /** The caller's decoded sort keys; absent or empty when they asked for no order. */
  readonly sort?: ReadonlyArray<SortKey>;
  /**
   * The resource's own order, used when the caller supplied no `sort`. The
   * `id` tiebreak is appended unless its last term already orders by `id`.
   */
  readonly fallback?: ReadonlyArray<OrderTerm<L>>;
  /** Direction of the `id` tiebreak appended to `fallback`. Default ascending. */
  readonly tiebreak?: "asc" | "desc";
  /** Overrides the derived allow-list. */
  readonly sortable?: SortableColumns<L>;
}

/**
 * Resolve a list request's ordering: the caller's `?sort=` when present, the
 * resource's `fallback` otherwise, always closed with an `id` tiebreak.
 *
 * Fails with {@link UnsupportedSortError} when `sort` names a field outside
 * the allow-list, naming the first such field. A repeated field keeps its
 * first occurrence, and the tiebreak takes the direction of
 * the last remaining key.
 */
export const resolveSortOrder = <L extends string>(
  options: ResolveSortOrderOptions<L>,
): Effect.Effect<ReadonlyArray<OrderTerm<L>>, UnsupportedSortError> =>
  Effect.suspend(() => {
    const id = options.view.id;
    return Arr.match(options.sort ?? [], {
      onEmpty: (): Effect.Effect<ReadonlyArray<OrderTerm<L>>, UnsupportedSortError> => {
        const fallback = options.fallback ?? [];
        if (endsInId(fallback, id)) return Effect.succeed(fallback);
        return Effect.succeed([...fallback, directed(id, options.tiebreak ?? "asc")]);
      },
      onNonEmpty: (sort) => {
        // SAFETY: the derived map's expressions are columns of `view`, whose
        // `id` names the same tables `L`.
        const sortable: SortableColumns<L> =
          options.sortable ?? (sortableColumnsFor(options.view) as SortableColumns<L>);
        // An own-property lookup, so `constructor` or `toString` are never fields.
        const lookup = (field: string): Option.Option<Expr.Expr<unknown, L>> =>
          Object.hasOwn(sortable, field) ? R.get(sortable, field) : Option.none();
        const effective = Arr.dedupeWith(sort, (self, that) => self.field === that.field);
        return Effect.forEach(effective, ({ field, direction }) =>
          Option.match(lookup(field), {
            onNone: () =>
              Effect.fail(
                new UnsupportedSortError({
                  field,
                  allowed: Arr.sort(R.keys(sortable), Order.String),
                }),
              ),
            onSome: (expr) => Effect.succeed(directed(expr, direction)),
          }),
        ).pipe(
          Effect.map((terms): ReadonlyArray<OrderTerm<L>> =>
            // A caller who sorted by `id` already asked for a total order.
            Arr.some(terms, (term) => term.expr.node === id.node)
              ? terms
              : [...terms, directed(id, Arr.lastNonEmpty(effective).direction)],
          ),
        );
      },
    });
  });

/** The options {@link chronologicalOrder} takes. */
export interface ChronologicalOrderOptions<L extends string> {
  /** The relation sorted; its `timestamp` column is the chronological axis. */
  readonly view: SortableRelation<L> & { readonly timestamp: Expr.Expr<unknown, L> };
  /** The caller's decoded sort keys, as for {@link resolveSortOrder}. */
  readonly sort?: ReadonlyArray<SortKey>;
  /** Direction of the default order. Default newest first. */
  readonly direction?: "asc" | "desc";
  /** As for {@link resolveSortOrder}. */
  readonly sortable?: SortableColumns<L>;
}

/**
 * {@link resolveSortOrder} with the commonest default: by `timestamp`,
 * newest first unless told otherwise, with a tiebreak that mirrors it.
 */
export const chronologicalOrder = <L extends string>(
  options: ChronologicalOrderOptions<L>,
): Effect.Effect<ReadonlyArray<OrderTerm<L>>, UnsupportedSortError> => {
  const { direction = "desc", ...rest } = options;
  return resolveSortOrder({
    ...rest,
    fallback: [directed(options.view.timestamp, direction)],
    tiebreak: direction,
  });
};
