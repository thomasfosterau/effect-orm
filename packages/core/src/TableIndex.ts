/**
 * Indexes:
 *
 *     const postsByAuthor = Index.make("posts_author_idx", posts, [posts.authorId, posts.createdAt])
 *     const liveEmails = Index.make("users_email_live", users, [users.email], {
 *       unique: true,
 *       where: isNull(users.deletedAt),
 *     })
 *
 * Postgres index methods, operator classes, ordering and storage parameters:
 *
 *     Index.make("posts_recent_idx", posts, [Index.key(posts.createdAt).desc().nullsLast()])
 *     Index.make("nodes_title_trgm_idx", nodes, [Index.key(nodes.title).op("gin_trgm_ops")], {
 *       using: "gin",
 *     })
 *     Index.make("nodes_embedding_idx", nodes, [Index.key(nodes.embedding).op("vector_cosine_ops")], {
 *       using: "hnsw",
 *       with: { m: 16, ef_construction: 64 },
 *     })
 *     Index.make("works_search_idx", works, [sql`to_tsvector('english', ${works.title})`], {
 *       using: "gin",
 *     })
 */
import { Compiler } from "./Dialect.ts";
import type { Expr, Predicate } from "./Expr.ts";
import type * as Requirement from "./Requirement.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";

export const KeyTypeId: unique symbol = Symbol.for("effect-orm/IndexKey");

/** An index key: an expression with an operator class, ordering and nulls ordering. */
export interface Key<out N extends string> {
  readonly [KeyTypeId]: typeof KeyTypeId;
  readonly expr: Expr<unknown, N>;
  readonly opclass: string | undefined;
  readonly order: "ASC" | "DESC" | undefined;
  readonly nulls: "FIRST" | "LAST" | undefined;
  /** An operator class, such as `gin_trgm_ops`, `jsonb_path_ops` or `vector_cosine_ops`. */
  readonly op: (opclass: string) => Key<N>;
  readonly asc: () => Key<N>;
  readonly desc: () => Key<N>;
  readonly nullsFirst: () => Key<N>;
  readonly nullsLast: () => Key<N>;
}

type KeyState<N extends string> = Pick<Key<N>, "expr" | "opclass" | "order" | "nulls">;

const makeKey = <N extends string>(s: KeyState<N>): Key<N> => ({
  [KeyTypeId]: KeyTypeId,
  ...s,
  op: (opclass) => makeKey({ ...s, opclass }),
  asc: () => makeKey({ ...s, order: "ASC" }),
  desc: () => makeKey({ ...s, order: "DESC" }),
  nullsFirst: () => makeKey({ ...s, nulls: "FIRST" }),
  nullsLast: () => makeKey({ ...s, nulls: "LAST" }),
});

/** Start an index key from a column or expression, to add `.op(...)`, `.desc()`, `.nullsLast()`... */
export const key = <N extends string>(expr: Expr<unknown, N>): Key<N> =>
  makeKey({ expr, opclass: undefined, order: undefined, nulls: undefined });

const isKey = (u: unknown): u is Key<string> =>
  typeof u === "object" && u !== null && KeyTypeId in u;

export interface IndexOptions<N extends string> {
  readonly unique?: boolean;
  /** A partial index. */
  readonly where?: Predicate<N>;
  /** The index method (Postgres): `btree` (the default), `hash`, `gin`, `gist`, `brin`, `hnsw`... */
  readonly using?:
    | "btree"
    | "hash"
    | "gin"
    | "gist"
    | "spgist"
    | "brin"
    | "hnsw"
    | "ivfflat"
    | (string & {});
  /** Storage parameters (Postgres): `WITH (fillfactor = 70)`, `{ m: 16 }` for HNSW... */
  readonly with?: Readonly<Record<string, string | number | boolean>>;
  /**
   * Objects the index needs, such as the extension that provides its method
   * or operator class (`pg_trgm` for `gin_trgm_ops`). They are created
   * first, and `Database.make` checks that the database declares them.
   */
  readonly requires?: ReadonlyArray<object>;
}

/** An index, by name, needing `R` of its database (see `IndexOptions.requires`). */
export type Index<N extends string = string, R extends string = never> = Requirement.With<
  SchemaObject.SchemaObject & { readonly name: N },
  R
>;

type RequiresOf<O> = O extends { readonly requires: ReadonlyArray<infer P> }
  ? Requirement.ProvidedBy<P>
  : never;

export interface IndexDefinition {
  readonly table: string;
  readonly namespace?: string;
  /** Each key as SQL: the expression, then its operator class and ordering. */
  readonly on: ReadonlyArray<string>;
  readonly unique: boolean;
  readonly where?: string;
  readonly using?: string;
  readonly with?: Readonly<Record<string, string | number | boolean>>;
}

export const make = <
  const N extends string,
  T extends Table.AnyTable,
  const O extends IndexOptions<Table.Scope<T>> = IndexOptions<Table.Scope<T>>,
>(
  name: N,
  table: T,
  on: ReadonlyArray<Expr<unknown, Table.Scope<T>> | Key<Table.Name<T>>>,
  options?: O,
): Index<N, RequiresOf<O>> =>
  SchemaObject.make(
    {
      kind: "index",
      name,
      snapshot: (ctx) => {
        const c = new Compiler(ctx.dialect, true);
        const m = Table.meta(table);
        const postgresOnly = (what: string) => {
          if (ctx.dialect.name !== "postgres") {
            throw new Error(`Index ${name}: ${what} is Postgres only (not ${ctx.dialect.name})`);
          }
        };
        if (options?.using !== undefined) postgresOnly("USING");
        if (options?.with !== undefined) postgresOnly("WITH");
        const renderKey = (entry: Expr<unknown, string> | Key<string>): string => {
          const k = isKey(entry) ? entry : key(entry);
          // A bare column is written as is; any other expression goes in parentheses.
          const sql = c.node(k.expr.node, false);
          let out = k.expr.node._tag === "Column" ? sql : `(${sql})`;
          if (k.opclass !== undefined) {
            postgresOnly("an operator class");
            out += ` ${k.opclass}`;
          }
          if (k.order !== undefined) out += ` ${k.order}`;
          if (k.nulls !== undefined) out += ` NULLS ${k.nulls}`;
          return out;
        };
        return {
          dependsOn: [
            ctx.relationKey(Table.qualifiedName(table)),
            ...(options?.requires ?? []).map(ctx.keyOf),
          ],
          definition: {
            table: m.sqlName,
            ...(m.namespace !== undefined ? { namespace: m.namespace } : {}),
            on: on.map(renderKey),
            unique: options?.unique ?? false,
            ...(options?.where ? { where: c.node(options.where.node, false) } : {}),
            ...(options?.using !== undefined ? { using: options.using } : {}),
            ...(options?.with !== undefined ? { with: options.with } : {}),
          } satisfies IndexDefinition,
        };
      },
    },
    { name },
  ) as Index<N, RequiresOf<O>>;
