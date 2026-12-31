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
import { type CollationRef, collationSql } from "./Column.ts";
import { DeclarationError } from "./DeclarationError.ts";
import { definedKeys } from "./internal/defined.ts";
import { Compiler } from "./Dialect.ts";
import type { Expr, Predicate } from "./Expr.ts";
import type * as Requirement from "./Requirement.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { isObjectOrArray, isString } from "effect/Predicate";

export const KeyTypeId: unique symbol = Symbol.for("effect-orm/IndexKey");

/** An index key: an expression with an operator class, ordering and nulls ordering. */
export interface Key<out N extends string> {
  readonly [KeyTypeId]: typeof KeyTypeId;
  readonly expr: Expr<unknown, N>;
  readonly opclass: Option.Option<string>;
  readonly order: Option.Option<"ASC" | "DESC">;
  readonly nulls: Option.Option<"FIRST" | "LAST">;
  /** The key's collation, and the declared collation it needs, if any. */
  readonly collation: Option.Option<{ readonly sql: string; readonly ref?: CollationRef }>;
  /** An operator class, such as `gin_trgm_ops`, `jsonb_path_ops` or `vector_cosine_ops`. */
  readonly op: (opclass: string) => Key<N>;
  readonly asc: () => Key<N>;
  readonly desc: () => Key<N>;
  readonly nullsFirst: () => Key<N>;
  readonly nullsLast: () => Key<N>;
  /**
   * `COLLATE`: the collation the key is ordered by, a built-in one by name
   * or a declared `Pg.Collation` (created first). A query uses the index
   * when it compares with the same collation.
   */
  readonly collate: (collation: string | CollationRef) => Key<N>;
}

type KeyState<N extends string> = Pick<
  Key<N>,
  "expr" | "opclass" | "order" | "nulls" | "collation"
>;

const makeKey = <N extends string>(keyState: KeyState<N>): Key<N> => ({
  [KeyTypeId]: KeyTypeId,
  ...keyState,
  op: (opclass) => makeKey({ ...keyState, opclass: Option.some(opclass) }),
  asc: () => makeKey({ ...keyState, order: Option.some("ASC") }),
  desc: () => makeKey({ ...keyState, order: Option.some("DESC") }),
  nullsFirst: () => makeKey({ ...keyState, nulls: Option.some("FIRST") }),
  nullsLast: () => makeKey({ ...keyState, nulls: Option.some("LAST") }),
  collate: (collation) =>
    makeKey({
      ...keyState,
      collation: Option.some({
        sql: collationSql(collation),
        ...definedKeys({ ref: isString(collation) ? undefined : collation }),
      }),
    }),
});

/** Start an index key from a column or expression, to add `.op(...)`, `.desc()`, `.nullsLast()`... */
export const key = <N extends string>(expr: Expr<unknown, N>): Key<N> =>
  makeKey({
    expr,
    opclass: Option.none(),
    order: Option.none(),
    nulls: Option.none(),
    collation: Option.none(),
  });

const isKey = <A>(input: A): input is A & Key<string> =>
  isObjectOrArray(input) && KeyTypeId in input;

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
   * `INCLUDE (...)` (Postgres): columns stored in the index but not keyed by
   * it, so a query that reads only them is answered from the index alone.
   */
  readonly include?: ReadonlyArray<Expr<unknown, N>>;
  /** `NULLS NOT DISTINCT` (Postgres 15+): a unique index allows one NULL, not many. */
  readonly nullsNotDistinct?: boolean;
  /**
   * The index is built ahead of the migration with
   * `Pg.Index.buildConcurrently` (`CREATE INDEX CONCURRENTLY`, which cannot
   * run in the migration's transaction). The migration then creates it
   * `IF NOT EXISTS`, which does nothing when it was built. Postgres only.
   */
  readonly concurrently?: boolean;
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
  /** `INCLUDE` columns, as SQL. */
  readonly include?: ReadonlyArray<string>;
  readonly nullsNotDistinct?: true;
  /** Built ahead with `CREATE INDEX CONCURRENTLY`: created `IF NOT EXISTS`. */
  readonly concurrently?: true;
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
  // SAFETY: the index is made from the declaration; its name and requirements are the declared
  // ones.
  SchemaObject.make(
    {
      kind: "index",
      name,
      snapshot: (ctx) => {
        const compiler = new Compiler(ctx.dialect, true);
        const metaResult = Table.meta(table);
        const postgresOnly = (what: string) => {
          if (ctx.dialect.name !== "postgres") {
            throw new DeclarationError({
              message: `Index ${name}: ${what} is Postgres only (not ${ctx.dialect.name})`,
            });
          }
        };
        if (options?.using !== undefined) postgresOnly("USING");
        if (options?.with !== undefined) postgresOnly("WITH");
        if (options?.include !== undefined) postgresOnly("INCLUDE");
        if (options?.nullsNotDistinct) postgresOnly("NULLS NOT DISTINCT");
        if (options?.concurrently) postgresOnly("CONCURRENTLY");
        const renderKey = (entry: Expr<unknown, string> | Key<string>): string => {
          const currentEntry = isKey(entry) ? entry : key(entry);
          // A bare column is written as is; any other expression goes in parentheses.
          const sql = compiler.node(currentEntry.expr.node, false);
          let out = currentEntry.expr.node._tag === "Column" ? sql : `(${sql})`;
          if (Option.isSome(currentEntry.opclass)) {
            postgresOnly("an operator class");
            out += ` ${currentEntry.opclass.value}`;
          }
          if (Option.isSome(currentEntry.collation))
            out += ` COLLATE ${currentEntry.collation.value.sql}`;
          if (Option.isSome(currentEntry.order)) out += ` ${currentEntry.order.value}`;
          if (Option.isSome(currentEntry.nulls)) {
            if (ctx.dialect.name !== "postgres") {
              throw new DeclarationError({
                message: `Index ${name}: NULLS ${currentEntry.nulls.value} is Postgres only in an index`,
              });
            }
            out += ` NULLS ${currentEntry.nulls.value}`;
          }
          return out;
        };
        return {
          dependsOn: [
            ctx.relationKey(Table.qualifiedName(table)),
            ...(options?.requires ?? []).map(ctx.keyOf),
            ...on.flatMap((value) =>
              isKey(value)
                ? Option.toArray(
                    Option.flatMapNullishOr(value.collation, (collation) => collation.ref),
                  ).map(ctx.keyOf)
                : [],
            ),
          ],
          definition: {
            table: metaResult.sqlName,
            ...definedKeys({ namespace: metaResult.namespace }),
            on: on.map(renderKey),
            unique: options?.unique ?? false,
            ...definedKeys({
              where: options?.where ? compiler.node(options.where.node, false) : undefined,
            }),
            ...definedKeys({ using: options?.using, with: options?.with }),
            ...definedKeys({
              include:
                options?.include !== undefined && Array.isReadonlyArrayNonEmpty(options.include)
                  ? options.include.map((expr) => compiler.node(expr.node, false))
                  : undefined,
            }),
            ...definedKeys({
              nullsNotDistinct: options?.nullsNotDistinct ? (true as const) : undefined,
            }),
            ...definedKeys({ concurrently: options?.concurrently ? (true as const) : undefined }),
          } satisfies IndexDefinition,
        };
      },
    },
    { name },
  ) as Index<N, RequiresOf<O>>;
