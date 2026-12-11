export * as Client from "./Client.ts";
export * as Column from "./Column.ts";
export * as Constraint from "./Constraint.ts";
export * as Database from "./Database.ts";
export * as DatabaseError from "./DatabaseError.ts";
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
  ne,
  not,
  notBetween,
  notExists,
  notIlike,
  notInArray,
  notLike,
  nullif,
  or,
  scalar,
  sql,
  sum,
  sumDistinct,
} from "./Expr.ts";
export { except, exceptAll, excluded, intersect, intersectAll, union, unionAll } from "./Query.ts";
