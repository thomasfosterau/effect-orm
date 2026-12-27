export * as Client from "./Client.ts";
export * as Column from "./Column.ts";
export * as Constraint from "./Constraint.ts";
export * as Database from "./Database.ts";
export * as DatabaseError from "./DatabaseError.ts";
export { DeclarationError } from "./DeclarationError.ts";
export * as Dialect from "./Dialect.ts";
export * as Expr from "./Expr.ts";
export * as Index from "./TableIndex.ts";
export * as Json from "./Json.ts";
export * as Migration from "./Migration.ts";
export * as Observability from "./Observability.ts";
export * as Query from "./Query.ts";
export * as Relation from "./Relation.ts";
export * as Repository from "./Repository.ts";
export * as Requirement from "./Requirement.ts";
export * as Resolver from "./Resolver.ts";
export * as SchemaObject from "./SchemaObject.ts";
export * as Snapshot from "./Snapshot.ts";
export * as Table from "./Table.ts";
export * as View from "./View.ts";
export { DecodeError, EncodeError, type QueryError, type WriteError } from "./Connection.ts";
export { comment, commentOf } from "./Comment.ts";

// Drizzle-style flat imports for the things you type all day.
export {
  and,
  arrayContained,
  arrayContains,
  arrayOverlaps,
  asc,
  avg,
  avgDistinct,
  between,
  caseOf,
  caseWhen,
  cast,
  coalesce,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  greatest,
  gt,
  gte,
  ilike,
  inArray,
  isDistinctFrom,
  isNotDistinctFrom,
  isNotNull,
  isNull,
  least,
  like,
  lt,
  lte,
  max,
  min,
  named,
  ne,
  not,
  notBetween,
  notExists,
  notIlike,
  notInArray,
  notLike,
  nullif,
  or,
  row,
  scalar,
  sql,
  stringAgg,
  sum,
  sumDistinct,
} from "./Expr.ts";
export {
  countOf,
  except,
  exceptAll,
  excluded,
  intersect,
  intersectAll,
  natural,
  union,
  unionAll,
  using,
} from "./Query.ts";
// SQL functions both dialects have (Postgres-only ones: `Postgres` in the pg package).
export {
  abs,
  ceil,
  collate,
  concat,
  exp,
  floor,
  left,
  length,
  ln,
  log10,
  lower,
  ltrim,
  mod,
  now,
  position,
  power,
  replace,
  right,
  round,
  rtrim,
  sign,
  sqrt,
  substr,
  trim,
  trunc,
  upper,
} from "./Functions.ts";
// Window functions: each takes its window with `.over(...)`, as aggregates can.
export {
  cumeDist,
  denseRank,
  firstValue,
  lag,
  lastValue,
  lead,
  nthValue,
  ntile,
  percentRank,
  rank,
  rowNumber,
} from "./Window.ts";
export type {
  AggregateOrder,
  FilterableAggregate,
  Frame,
  FrameBound,
  FrameValueWindowFunction,
  ValueWindowFunction,
  WindowFunction,
  WindowMarker,
  WindowSpec,
  Windowable,
} from "./Expr.ts";
