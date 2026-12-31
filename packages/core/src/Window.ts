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
import {
  type AnyCodec,
  type AnyExpr,
  type Expr,
  type FrameValueWindowFunction,
  isExpr,
  type Node,
  type Nullable,
  nullable,
  param,
  raw,
  SqlNumber,
  type ValueWindowFunction,
  windowFunction,
  type WindowFunction,
} from "./Expr.ts";
import { DeclarationError } from "./DeclarationError.ts";

const Int: AnyCodec = SqlNumber;

/** A ranking function: never NULL, whatever its window reads. */
const ranking = (node: Node, schema: AnyCodec = Int): WindowFunction<number> =>
  // SAFETY: a ranking function decodes to a number.
  windowFunction(node, schema) as WindowFunction<number>;

/**
 * A function of `anyExpr`'s value on another row: built over `e.node`, and over
 * `e.selectNode` for the select list when `anyExpr` has one (a `jsonb` value is
 * selected as text for its schema to parse).
 */
const valueWindow = <W>(
  anyExpr: AnyExpr,
  call: (arg: Node, select: boolean) => Node,
  schema: AnyCodec | ((spec?: { readonly frame?: unknown }) => AnyCodec),
): W =>
  // SAFETY: the window function decodes with the aggregate's schema, as `W` states.
  windowFunction(
    call(anyExpr.node, false),
    schema,
    true,
    anyExpr.selectNode && call(anyExpr.selectNode, true),
  ) as W;

/** `row_number()`: the row's position in its partition, from 1. */
export const rowNumber = (): WindowFunction<number> => ranking(raw("row_number()"));

/** `rank()`: the row's rank in its partition, with gaps after ties. */
export const rank = (): WindowFunction<number> => ranking(raw("rank()"));

/** `dense_rank()`: the row's rank in its partition, without gaps. */
export const denseRank = (): WindowFunction<number> => ranking(raw("dense_rank()"));

/** `percent_rank()`: `(rank - 1) / (rows - 1)`, from 0 to 1. */
export const percentRank = (): WindowFunction<number> => ranking(raw("percent_rank()"), SqlNumber);

/** `cume_dist()`: the fraction of the partition's rows up to this row's last peer. */
export const cumeDist = (): WindowFunction<number> => ranking(raw("cume_dist()"), SqlNumber);

/** `ntile(n)`: the bucket, from 1 to `count`, of rows split as evenly as possible. */
export const ntile = (count: number): WindowFunction<number> => {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new DeclarationError({ message: `ntile takes a whole number of buckets, not ${count}` });
  return ranking(raw(`ntile(${count})`));
};

const shift =
  (name: "lag" | "lead") =>
  <T, L extends string, const D extends T | Expr<T, string> = never>(
    expr: Expr<T, L>,
    offset = 1,
    defaultValue?: D,
  ): ValueWindowFunction<
    [D] extends [never] ? Nullable<T> : T,
    L | (D extends Expr<any, infer DL> ? DL : never)
  > => {
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new DeclarationError({ message: `${name} takes a whole number offset, not ${offset}` });
    const fallback = (select: boolean): Array<string | Node> =>
      defaultValue === undefined
        ? []
        : isExpr(defaultValue)
          ? [", ", (select && defaultValue.selectNode) || defaultValue.node]
          : [
              ", ",
              !select && expr.bind ? expr.bind(defaultValue) : param(defaultValue, expr.schema),
            ];
    return valueWindow(
      expr,
      (arg, select) => raw(`${name}(`, arg, `, ${offset}`, ...fallback(select), ")"),
      defaultValue === undefined ? nullable(expr.schema) : expr.schema,
    );
  };

/**
 * `lag(e, offset, default)`: `e` on the row `offset` rows (1 by default)
 * before this one in the partition, or `default` (NULL) when there is none.
 */
export const lag = shift("lag");

/** `lead(e, offset, default)`: as `lag`, `offset` rows after. */
export const lead = shift("lead");

/**
 * `first_value(e)`: `expr` on the frame's first row. With an explicit `frame`,
 * which may be empty (`[{ preceding: 2 }, { preceding: 1 }]` on the first
 * row), the result is nullable.
 */
export const firstValue = <T, L extends string>(expr: Expr<T, L>): FrameValueWindowFunction<T, L> =>
  valueWindow(expr, (arg) => raw("first_value(", arg, ")"), frameValue(expr));

/**
 * `last_value(e)`: `expr` on the frame's last row. With an ORDER BY the frame
 * ends at the current row unless given a `frame`, which makes the result
 * nullable, as for `firstValue`.
 */
export const lastValue = <T, L extends string>(expr: Expr<T, L>): FrameValueWindowFunction<T, L> =>
  valueWindow(expr, (arg) => raw("last_value(", arg, ")"), frameValue(expr));

/** `anyExpr`'s codec, nullable with an explicit frame, which may hold no rows. */
const frameValue =
  (anyExpr: AnyExpr) =>
  (spec?: { readonly frame?: unknown }): AnyCodec =>
    spec?.frame === undefined ? anyExpr.schema : nullable(anyExpr.schema);

/** `nth_value(e, n)`: `expr` on the frame's `n`th row (from 1), or NULL. */
export const nthValue = <T, L extends string>(
  expr: Expr<T, L>,
  count: number,
): ValueWindowFunction<Nullable<T>, L> => {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new DeclarationError({ message: `nth_value takes a row number from 1, not ${count}` });
  return valueWindow(expr, (arg) => raw("nth_value(", arg, `, ${count})`), nullable(expr.schema));
};
