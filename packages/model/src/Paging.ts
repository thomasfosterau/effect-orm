/**
 * Offset paging over a list query: the window-count column that carries the
 * total alongside each page, the page it becomes, and bounded `limit` /
 * `offset` schemas.
 *
 * @module Paging
 */
import * as Expr from "@thomasfosterau/effect-orm/Expr";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";

/** The selection key {@link totalCountColumn} is read back under. */
export const TOTAL_COUNT_ALIAS = "__totalCount";

/**
 * `count(*) OVER ()`: the number of rows matching the query before `LIMIT`
 * and `OFFSET`, repeated on every row. Spread it into a selection, so one
 * query returns both the page and the total.
 */
export const totalCountColumn = { [TOTAL_COUNT_ALIAS]: Expr.count().over() } as const;

/** One page of a list and the total it was cut from. */
export interface Page<TResource> {
  readonly items: ReadonlyArray<TResource>;
  readonly totalCount: number;
}

/**
 * The total a page's rows carry. An empty page has none, and reports `0`:
 * an offset past the end reads as an empty list, not as an unknown total.
 */
const totalFrom = (rows: ReadonlyArray<unknown>): number =>
  Arr.match(rows, {
    onEmpty: () => 0,
    onNonEmpty: ([first]) =>
      P.hasProperty(first, TOTAL_COUNT_ALIAS) ? Number(first[TOTAL_COUNT_ALIAS]) : 0,
  });

/** A page from rows selected with {@link totalCountColumn}, each mapped to a resource. */
export const pageOf = <TRow, TResource>(
  rows: ReadonlyArray<TRow>,
  toResource: (row: TRow) => TResource,
): Page<TResource> => ({ items: Arr.map(rows, toResource), totalCount: totalFrom(rows) });

/** A page of items already built from `rows`, with the total `rows` carry. */
export const pageWithTotal = <TResource>(
  items: ReadonlyArray<TResource>,
  rows: ReadonlyArray<unknown>,
): Page<TResource> => ({ items, totalCount: totalFrom(rows) });

/**
 * `AND` of the filters present: `undefined` when there are none, the filter
 * itself when there is one.
 */
export const combineFilters = <L extends string>(
  ...filters: ReadonlyArray<Expr.Expr<boolean | null, L> | undefined>
): Expr.Expr<boolean | null, L> | undefined => {
  const present = Arr.filter(filters, P.isNotUndefined);
  return Arr.match(present, {
    onEmpty: () => undefined,
    onNonEmpty: (all) => (all.length === 1 ? all[0] : Expr.and(...all)),
  });
};

/**
 * `limit` / `offset` schemas for a list endpoint: `limit` an integer in
 * `1..maxLimit` defaulting to `defaultLimit`, `offset` a natural number
 * defaulting to `0`.
 */
export const boundedPagination = (options: {
  readonly maxLimit: number;
  readonly defaultLimit: number;
}) => {
  const { maxLimit, defaultLimit } = options;
  const Limit = Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: maxLimit, exclusiveMinimum: true })),
  );
  const Offset = Schema.Natural;
  const Input = Schema.Struct({
    limit: Limit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultLimit))),
    offset: Offset.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  });
  return { Limit, Offset, Input };
};

/** What {@link boundedPagination} returns. */
export type BoundedPagination = ReturnType<typeof boundedPagination>;
