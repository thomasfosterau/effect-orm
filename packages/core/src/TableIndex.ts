/**
 * Indexes:
 *
 *     const postsByAuthor = Index.make("posts_author_idx", posts, [posts.authorId, posts.createdAt])
 *     const liveEmails = Index.make("users_email_live", users, [users.email], {
 *       unique: true,
 *       where: isNull(users.deletedAt),
 *     })
 */
import { Compiler } from "./Dialect.ts";
import type { Expr, Predicate } from "./Expr.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";

export interface IndexOptions<N extends string> {
  readonly unique?: boolean;
  /** A partial index. */
  readonly where?: Predicate<N>;
}

export const make = <T extends Table.AnyTable>(
  name: string,
  table: T,
  on: ReadonlyArray<Expr<unknown, Table.Name<T>>>,
  options?: IndexOptions<Table.Name<T>>,
): SchemaObject.SchemaObject =>
  SchemaObject.make({
    kind: "index",
    name,
    snapshot: (ctx) => {
      const c = new Compiler(ctx.dialect, true);
      const m = Table.meta(table);
      return {
        dependsOn: [ctx.relationKey(Table.qualifiedName(table))],
        definition: {
          table: m.sqlName,
          ...(m.namespace !== undefined ? { namespace: m.namespace } : {}),
          on: on.map((e) => c.node(e.node, false)),
          unique: options?.unique ?? false,
          ...(options?.where ? { where: c.node(options.where.node, false) } : {}),
        },
      };
    },
  });
