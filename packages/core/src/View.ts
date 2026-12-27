/**
 * Views, defined with the query builder:
 *
 *     const publishedPosts = View.make("published_posts", (q) =>
 *       q.select({ id: posts.id, title: posts.title, author: users.name })
 *         .from(posts)
 *         .innerJoin(users, eq(posts.authorId, users.id))
 *         .where(eq(posts.status, "published")),
 *     )
 *
 * A view is selectable like a table, with columns typed from the query
 * (`publishedPosts.author` is an `Expr<string>`), and it is a schema object:
 * declare it in a database and the migrator creates it after the tables it
 * reads, and recreates it when they change.
 */
import type * as DialectTypes from "./Dialect.ts";
import type { AnyFields, UnknownFields } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import type * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import type { Connection } from "./Connection.ts";
import type { Dialect } from "./Dialect.ts";
import type { AnyExpr, ExprTables } from "./Expr.ts";
import { snakeCase } from "./Column.ts";
import {
  type CteOptions,
  type Derived,
  SelectBuilder,
  type SelectQuery,
  type Selection,
  SourceKeys,
  type UnboundQuery,
  type ViewDefinition,
} from "./Query.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import { defined } from "./internal/defined.ts";
import * as Predicate from "effect/Predicate";

export const ViewTypeId: unique symbol = Symbol.for("effect-orm/View");
export type ViewTypeId = typeof ViewTypeId;

/** What a view is defined as. */
export interface ViewConfig {
  readonly name: string;
  /** The view's query, with values inlined, as `CREATE VIEW` would use it. */
  readonly sql: (dialect: Dialect) => string;
  /** SQL names of the tables and views the query reads. */
  readonly sources: ReadonlyArray<string>;
  /** @internal */
  readonly inline: ViewDefinition["inline"];
}

export interface ViewOptions {
  /**
   * How the SQL names of the view's columns follow from the selection's keys,
   * which name them by default: `"snake_case"`, or a function of the key. A
   * column given its own name with `named(expr, name)` keeps that one.
   */
  readonly naming?: "snake_case" | ((key: string) => string);
}

export type View<Name extends string, Row> = Table.Table<Name, Table.DerivedColumns<Name, Row>> & {
  readonly [ViewTypeId]: ViewConfig;
} & SchemaObject.SchemaObject;

export const isView = (
  u: unknown,
): u is Table.AnyTable & SchemaObject.SchemaObject & { readonly [ViewTypeId]: ViewConfig } =>
  Predicate.isObjectOrArray(u) && ViewTypeId in u;

/** The view's name, query and sources (Drizzle's `getViewConfig`). Its columns: `Table.getColumns`. */
export const getConfig = (view: { readonly [ViewTypeId]: ViewConfig }): ViewConfig =>
  view[ViewTypeId];

/**
 * A view's query as a subquery source under `alias`, with the view's columns:
 * `FROM (SELECT ...) AS "p"` instead of `FROM "published_posts"`. Use it like
 * any `query.as(alias)`, `db.with` included.
 *
 *     const p = View.inline(publishedPosts, "p")
 *     db.select({ title: p.title }).from(p).where(eq(p.author, "Ada"))
 *
 * The database need not have the view, but must have the tables it reads. A
 * materialized view's query is computed afresh, not read from its last refresh.
 */
export const inline = <
  V extends Table.AnyTable & { readonly [ViewTypeId]: ViewConfig },
  const A extends string,
>(
  view: V,
  alias: A,
  options?: CteOptions,
): Derived<A, Table.Select<V>, never, Table.Dialects<V>> =>
  // SAFETY: the subquery selects the view's columns, and takes no other table's.
  view[ViewTypeId].inline(alias, options) as any;

/** Unbound query builders, for view definitions. */
export interface QueryBuilders {
  select<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  selectDistinctOn<const On extends ReadonlyArray<AnyExpr>, const S extends Selection>(
    on: On,
    selection: S,
  ): SelectBuilder<S, never, ExprTables<On[number]> | DialectTypes.PostgresOnly>;
}

// SAFETY: every member throws when read, so the empty object is never used as a connection.
const unbound: Connection = new Proxy({} as Connection, {
  get: () => {
    throw new DeclarationError({ message: "A view definition cannot be run as a query" });
  },
});

const builders: QueryBuilders = {
  select: (selection) => new SelectBuilder(() => unbound, selection, false),
  selectDistinct: (selection) => new SelectBuilder(() => unbound, selection, true),
  selectDistinctOn: (on, selection) =>
    new SelectBuilder(
      () => unbound,
      selection,
      on.map((e) => e.node),
    ),
};

/** Any query a view can be defined by. */
export type AnyQuery = SelectQuery<AnyFields, any, any, any, any, any, any>;

/** A view's definition: a query over the tables it names. */
export type Define<Q> = (q: QueryBuilders) => Q & NoMissingTables<Q>;

/** The row type of a view's query. */
export type RowOf<Q> = Q extends Effect.Effect<ReadonlyArray<infer R>, any, any> ? R : never;
type NoMissingTables<Q> =
  Q extends Effect.Effect<any, any, infer R>
    ? [Exclude<R, UnboundQuery>] extends [never]
      ? unknown
      : "A view's selection reads a table that is not in its query."
    : never;

/**
 * @internal A view-like schema object: `kind` and extra definition fields
 * let dialect packages add their own (Postgres materialized views).
 */
export const unsafeMake = (options: {
  readonly kind: string;
  readonly namespace: Option.Option<string>;
  readonly name: string;
  readonly define: (q: QueryBuilders) => SelectQuery<AnyFields, any, any, any, any, any, any>;
  readonly definition?: UnknownFields;
  readonly options: Option.Option<ViewOptions>;
}): any =>
  makeView(
    options.namespace,
    options.name,
    options.define,
    options.options,
    options.kind,
    options.definition,
  );

const makeView = (
  namespace: Option.Option<string>,
  name: string,
  define: (q: QueryBuilders) => SelectQuery<AnyFields, any, any, any, any, any, any>,
  options: Option.Option<ViewOptions>,
  kind = "view",
  extra: UnknownFields = {},
): any => {
  const naming = Option.getOrUndefined(options)?.naming ?? ((key: string) => key);
  const nameOf = naming === "snake_case" ? snakeCase : naming;
  const definition = define(builders).viewDefinition(
    (key, field) => Option.getOrUndefined(field)?.columnName ?? nameOf(key),
  );
  const table = Table.unsafeMakeDerived(name, definition.columns, {
    sqlName: name,
    names: definition.names,
    ...Option.match(namespace, { onNone: () => ({}), onSome: (schema) => ({ namespace: schema }) }),
  });
  return {
    ...SchemaObject.make(
      defined<SchemaObject.Definition>({
        kind,
        name,
        namespace: Option.getOrUndefined(namespace),
        snapshot: (ctx) => ({
          dependsOn: Array.dedupe(definition.sources.map(ctx.relationKey)),
          definition: { sql: definition.sql(ctx.dialect), ...extra },
        }),
      }),
    ),
    ...table,
    [Table.TableTypeId]: Table.meta(table),
    [ViewTypeId]: {
      name,
      sql: definition.sql,
      sources: definition.sources,
      inline: definition.inline,
    },
    [SourceKeys]: definition.keys,
  };
};

export const make = <
  const Name extends string,
  Q extends SelectQuery<AnyFields, any, any, any, any, any, any>,
>(
  name: Name,
  define: (q: QueryBuilders) => Q & NoMissingTables<Q>,
  options?: ViewOptions,
): View<Name, RowOf<Q>> => makeView(Option.none(), name, define, Option.fromUndefinedOr(options));

/** `make`, for a view in a namespace (a Postgres schema). */
export const makeIn =
  (namespace: string) =>
  <const Name extends string, Q extends SelectQuery<AnyFields, any, any, any, any, any, any>>(
    name: Name,
    define: (q: QueryBuilders) => Q & NoMissingTables<Q>,
    options?: ViewOptions,
  ): View<Name, RowOf<Q>> =>
    makeView(Option.some(namespace), name, define, Option.fromUndefinedOr(options));
