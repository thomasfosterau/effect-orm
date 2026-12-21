/**
 * Query builders.
 *
 * Builders are immutable and every finished builder IS an `Effect`: there is
 * no `.execute()`, you `yield*` the query (or pipe it, retry it, race it...).
 *
 *     const rows = yield* db.select({ id: users.id, title: posts.title })
 *       .from(users)
 *       .leftJoin(posts, eq(posts.authorId, users.id))
 *       .where(eq(users.isAdmin, true))
 *     // ReadonlyArray<{ readonly id: number; readonly title: Option<string> }>
 *
 * Type-level guarantees:
 *
 * - `where`, `orderBy`, `groupBy`, `having` and join conditions only accept
 *   expressions over tables that are already in the query.
 * - Columns selected from a table that is not in the query surface as an
 *   unsatisfiable requirement, `TableNotInQuery<"posts">`, so the effect
 *   cannot be run until the table is joined.
 * - Outer joins make the joined table's columns nullable in the result.
 * - Joining the same table twice is rejected; use `Table.alias`.
 * - `update` and `deleteFrom` are not runnable until you say which rows:
 *   `.where(...)` or an explicit `.all()`.
 * - Errors are precise: inserts without `returning` cannot fail with a
 *   `DecodeError`, `.one()` adds `Cause.NoSuchElementError` (as
 *   `effect/sql`'s `SqlSchema.findOne` does).
 *
 * Reactivity: inserts, updates and deletes invalidate the `Reactivity` key
 * of their table (its SQL name), plus row keys (`{ users: [1] }`) when the
 * statement pins primary key values. Inside a transaction that happens at
 * the outermost commit, and not at all on rollback. A select's `.reactive()`
 * stream re-runs the query whenever a table it reads is invalidated.
 *
 * This module is the public surface; the builders live in `internal/query/`.
 */
export {
  type SelectionField,
  type NestedSelection,
  type Selection,
  type SelectionResult,
  type InScope,
  GroupingSetId,
  type GroupingSet,
  type JoinUsing,
  type NaturalJoin,
  using,
  natural,
  type TableNotInQuery,
  type UnboundQuery,
} from "./internal/query/selection.ts";
export { isFlatSelection, type SqlPreview } from "./internal/query/plan.ts";
export {
  EmbedId,
  type Embedded,
  type Embeddable,
  isEmbeddable,
  ReturningQuery,
} from "./internal/query/returning.ts";
export { SourceKeys, type ReactiveOptions } from "./internal/query/keys.ts";
export {
  type SqliteConflictAction,
  type ConstraintTarget,
  InsertQuery,
  InsertBuilder,
  type InsertSource,
  excluded,
} from "./internal/query/insert.ts";
export { InsertSourceId, type LockStrength, type LockOptions } from "./internal/query/state.ts";
export {
  LateralTypeId,
  type Derived,
  type CteOptions,
  type CteSource,
  type UniqueCtes,
  SelectQuery,
  type AnySelect,
  type Row,
  type Sources,
  type Scope,
  type ViewDefinition,
  SelectBuilder,
} from "./internal/query/select.ts";
export { type StreamOptions } from "./internal/query/stream.ts";
export {
  type SetOperator,
  type AnySetOperand,
  type MatchingFields,
  type CompoundOrder,
  CompoundQuery,
  union,
  unionAll,
  intersect,
  intersectAll,
  except,
  exceptAll,
} from "./internal/query/compound.ts";
export {
  type ValuesColumn,
  values,
  type SearchOrder,
  type CyclePath,
  type RecursiveOptions,
  recursive,
} from "./internal/query/values.ts";
export { UpdateQuery, type UpdateWith, UpdateSet, UpdateBuilder } from "./internal/query/update.ts";
export { DeleteQuery, DeleteBuilder } from "./internal/query/delete.ts";
export {
  type MergeAction,
  type MergeTarget,
  type MergeInsert,
  MergeUsing,
  MergeMatched,
  MergeNotMatched,
  MergeQuery,
  MergeBuilder,
} from "./internal/query/merge.ts";
export {
  type InsertValues,
  type UnboundInsertBuilder,
  type UnboundBuilders,
  countOf,
  unbound,
} from "./internal/query/unbound.ts";
/** Exported for type tests. */
export type { DecodeError } from "./Connection.ts";
