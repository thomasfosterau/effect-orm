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
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type { ColumnConfig } from "./Column.ts";
import type { Connection } from "./Connection.ts";
import type { AnyCodec } from "./Expr.ts";
import { SelectBuilder, type SelectQuery, type Selection, SourceKeys } from "./Query.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";

export const ViewTypeId: unique symbol = Symbol.for("effect-orm/View");
export type ViewTypeId = typeof ViewTypeId;

type ViewColumns<Name extends string, Row> = {
  readonly [K in keyof Row]: Table.Column<
    Name,
    Schema.Codec<Row[K], any, never, never>,
    true,
    false
  >;
};

export type View<Name extends string, Row> = Table.Table<Name, ViewColumns<Name, Row>> & {
  readonly [ViewTypeId]: ViewTypeId;
} & SchemaObject.SchemaObject;

export const isView = (u: unknown): u is Table.AnyTable & SchemaObject.SchemaObject =>
  typeof u === "object" && u !== null && ViewTypeId in u;

/** Unbound query builders, for view definitions. */
export interface QueryBuilders {
  select<const S extends Selection>(selection: S): SelectBuilder<S, never>;
  selectDistinct<const S extends Selection>(selection: S): SelectBuilder<S, never>;
}

const unbound: Connection = new Proxy({} as Connection, {
  get: () => {
    throw new Error("A view definition cannot be run as a query");
  },
});

const builders: QueryBuilders = {
  select: (selection) => new SelectBuilder(() => unbound, selection, false),
  selectDistinct: (selection) => new SelectBuilder(() => unbound, selection, true),
};

type RowOf<Q> = Q extends Effect.Effect<ReadonlyArray<infer R>, any, any> ? R : never;
type NoMissingTables<Q> =
  Q extends Effect.Effect<any, any, infer R>
    ? [R] extends [never]
      ? unknown
      : "A view's selection reads a table that is not in its query."
    : never;

const viewConfig = (name: string): ColumnConfig => ({
  sqlType: "",
  name,
  notNull: true,
  primaryKey: false,
  autoIncrement: false,
  unique: false,
  defaultValue: undefined,
  defaultSql: undefined,
  defaultFn: undefined,
  references: undefined,
  dependsOn: [],
});

export const make = <
  const Name extends string,
  Q extends SelectQuery<Record<string, any>, any, any, any, any>,
>(
  name: Name,
  define: (q: QueryBuilders) => Q & NoMissingTables<Q>,
): View<Name, RowOf<Q>> => {
  const definition = define(builders).viewDefinition();
  const defs: Record<string, { schema: AnyCodec; config: ColumnConfig }> = {};
  for (const [key, schema] of Object.entries(definition.columns)) {
    defs[key] = { schema, config: viewConfig(key) };
  }
  const table = Table.unsafeMake(name, defs);
  return {
    ...SchemaObject.make({
      kind: "view",
      name,
      snapshot: (ctx) => ({
        dependsOn: [...new Set(definition.sources.map(ctx.relationKey))],
        definition: { sql: definition.sql(ctx.dialect) },
      }),
    }),
    ...table,
    [Table.TableTypeId]: Table.meta(table),
    [ViewTypeId]: ViewTypeId,
    [SourceKeys]: definition.keys,
  } as any;
};
