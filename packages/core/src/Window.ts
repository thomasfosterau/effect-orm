/**
 * Window functions, which both SQLite and Postgres have. Each is only an
 * expression once given its window with `.over({ partitionBy, orderBy,
 * frame })`, like the aggregates (`sum(x).over(...)`), and the result may
 * only be selected or ordered by: in WHERE, GROUP BY, HAVING or a join
 * condition it is a type error. The core package exports these flat.
 *
 *     db.select({
 *       title: posts.title,
 *       rank: rank().over({ partitionBy: [posts.authorId], orderBy: [desc(posts.views)] }),
 *       running: sum(posts.views).over({ orderBy: [posts.id], frame: { rows: ["unboundedPreceding", "currentRow"] } }),
 *     }).from(posts)
 *
 * To filter on a window function, select it in a subquery (`query.as(name)`)
 * and filter the outer query.
 */
import * as Schema from "effect/Schema";
import {
  type AnyCodec,
  type Expr,
  isExpr,
  type Node,
  param,
  raw,
  SqlNumber,
  windowFunction,
  type WindowFunction,
} from "./Expr.ts";

const Int: AnyCodec = SqlNumber;

/** `row_number()`: the row's position in its partition, from 1. */
export const rowNumber = (): WindowFunction<number> => windowFunction(raw("row_number()"), Int);

/** `rank()`: the row's rank in its partition, with gaps after ties. */
export const rank = (): WindowFunction<number> => windowFunction(raw("rank()"), Int);

/** `dense_rank()`: the row's rank in its partition, without gaps. */
export const denseRank = (): WindowFunction<number> => windowFunction(raw("dense_rank()"), Int);

/** `percent_rank()`: `(rank - 1) / (rows - 1)`, from 0 to 1. */
export const percentRank = (): WindowFunction<number> =>
  windowFunction(raw("percent_rank()"), SqlNumber);

/** `cume_dist()`: the fraction of the partition's rows up to this row's last peer. */
export const cumeDist = (): WindowFunction<number> => windowFunction(raw("cume_dist()"), SqlNumber);

/** `ntile(n)`: the bucket, from 1 to `n`, of rows split as evenly as possible. */
export const ntile = (n: number): WindowFunction<number> => {
  if (!Number.isSafeInteger(n) || n < 1)
    throw new Error(`ntile takes a whole number of buckets, not ${n}`);
  return windowFunction(raw(`ntile(${n})`), Int);
};

const shift =
  (name: "lag" | "lead") =>
  <T, L extends string, const D extends T | Expr<T, string> | undefined = undefined>(
    e: Expr<T, L>,
    offset = 1,
    defaultValue?: D,
  ): WindowFunction<
    undefined extends D ? T | null : T,
    L | (D extends Expr<any, infer DL> ? DL : never)
  > => {
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error(`${name} takes a whole number offset, not ${offset}`);
    const args: Array<string | Node> = [`${name}(`, e.node, `, ${offset}`];
    if (defaultValue !== undefined)
      args.push(", ", isExpr(defaultValue) ? defaultValue.node : param(defaultValue, e.schema));
    args.push(")");
    return windowFunction(raw(...args), Schema.NullOr(e.schema), true);
  };

/**
 * `lag(e, offset, default)`: `e` on the row `offset` rows (1 by default)
 * before this one in the partition, or `default` (NULL) when there is none.
 */
export const lag = shift("lag");

/** `lead(e, offset, default)`: as `lag`, `offset` rows after. */
export const lead = shift("lead");

/** `first_value(e)`: `e` on the frame's first row. */
export const firstValue = <T, L extends string>(e: Expr<T, L>): WindowFunction<T, L> =>
  windowFunction(raw("first_value(", e.node, ")"), e.schema, true);

/**
 * `last_value(e)`: `e` on the frame's last row. With an ORDER BY the frame
 * ends at the current row unless given a `frame`.
 */
export const lastValue = <T, L extends string>(e: Expr<T, L>): WindowFunction<T, L> =>
  windowFunction(raw("last_value(", e.node, ")"), e.schema, true);

/** `nth_value(e, n)`: `e` on the frame's `n`th row (from 1), or NULL. */
export const nthValue = <T, L extends string>(
  e: Expr<T, L>,
  n: number,
): WindowFunction<T | null, L> => {
  if (!Number.isSafeInteger(n) || n < 1)
    throw new Error(`nth_value takes a row number from 1, not ${n}`);
  return windowFunction(raw("nth_value(", e.node, `, ${n})`), Schema.NullOr(e.schema), true);
};
