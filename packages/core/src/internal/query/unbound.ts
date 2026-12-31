import type { Connection } from "../../Connection.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import type * as DialectTypes from "../../Dialect.ts";
import {
  count,
  type Expr,
  make as makeExpr,
  type Predicate,
  scalar,
  SqlNumber,
} from "../../Expr.ts";
import type * as Table from "../../Table.ts";
import { DeleteBuilder } from "./delete.ts";
import { InsertBuilder, type InsertQuery } from "./insert.ts";
import { SelectBuilder } from "./select.ts";
import type { Selection } from "./selection.ts";
import { UpdateBuilder } from "./update.ts";

// SAFETY: every member throws when read, so the empty object is never used as a connection.
export const unboundConnection: Connection = new Proxy({} as Connection, {
  get: () => {
    throw new DeclarationError({
      message:
        "This query belongs to a definition (a view, function or trigger) and cannot be run: pass a dialect to toSQL()",
    });
  },
});
export const unboundRoute = () => unboundConnection;

/**
 * What an unbound `insert(table).values(...)` accepts: values, or
 * expressions over no table (a function's arguments and variables, a
 * trigger's `NEW` and `OLD`).
 */
export type InsertValues<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Insert<T>]:
    | Table.Insert<T>[K]
    | Expr<Exclude<Table.Insert<T>[K], undefined>, DialectTypes.Allowed<Table.Dialects<T>>>;
};

export interface UnboundInsertBuilder<T extends Table.AnyTable> {
  values(rows: InsertValues<T> | ReadonlyArray<InsertValues<T>>): InsertQuery<T, false>;
}

/**
 * Query builders bound to no database, for statements that become part of
 * a definition rather than run: function and trigger bodies. Their values
 * are inlined as literals when the definition is rendered.
 */
export interface UnboundBuilders {
  select<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  insert<T extends Table.AnyTable>(table: T): UnboundInsertBuilder<T>;
  update<T extends Table.AnyTable>(table: T): UpdateBuilder<T, never, false>;
  deleteFrom<T extends Table.AnyTable>(table: T): DeleteBuilder<T, never, false>;
}

/**
 * `(SELECT count(*) FROM table WHERE ...)`: how many rows of `table` match,
 * as an expression. The condition may read the tables of an enclosing query
 * (a correlated count), which then must have them:
 *
 *     db.select({ name: users.name, posts: countOf(posts, eq(posts.authorId, users.id)) }).from(users)
 *
 * To run a count on its own, `db.count(table, where)`.
 */
export const countOf = <T extends Table.AnyTable, L extends string = never>(
  table: T,
  where?: Predicate<L>,
): Expr<number, Exclude<L, Table.Name<T>>> => {
  // SAFETY: the count reads `table`, which the signature takes.
  const selectQuery = unbound.select({ n: count() }).from(table as any);
  // SAFETY: the condition is over the query's tables, as the signature types it.
  const query = where === undefined ? selectQuery : (selectQuery.where as any)(where);
  // SAFETY: the count query is a subquery of one `n` column.
  return makeExpr(scalar(query as any).node, SqlNumber);
};

export const unbound: UnboundBuilders = {
  select: (selection) => new SelectBuilder(unboundRoute, selection, false),
  selectDistinct: (selection) => new SelectBuilder(unboundRoute, selection, true),
  // SAFETY: the builder is made for `table`; `Builders` types it per table at the call site.
  insert: (table) => new InsertBuilder(unboundConnection, table) as any,
  update: (table) => new UpdateBuilder(unboundConnection, table),
  deleteFrom: (table) => new DeleteBuilder(unboundConnection, table),
};
