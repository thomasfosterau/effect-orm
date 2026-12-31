/**
 * Schema objects: anything a migrator can create, change and drop.
 *
 * Tables and views are schema objects, and so are the dialect specific
 * kinds (Postgres enum types, functions, triggers...). Each one snapshots
 * itself to plain JSON: a kind, a name, the objects it depends on, and a
 * definition. Migrators diff those snapshots and render them per kind.
 *
 * `raw(...)` is the escape hatch: any SQL you can create and drop.
 */
import type { Dialect } from "./Dialect.ts";
import { definedKeys } from "./internal/defined.ts";
import * as Predicate from "effect/Predicate";

export const TypeId: unique symbol = Symbol.for("effect-orm/SchemaObject");
export type TypeId = typeof TypeId;

export interface ObjectSnapshot {
  readonly kind: string;
  readonly name: string;
  /** The Postgres schema the object lives in. Left out for the default one. */
  readonly namespace?: string;
  /** Keys (`kind:name`) of the objects this one needs. */
  readonly dependsOn: ReadonlyArray<string>;
  /** Plain JSON. Two snapshots with the same definition are the same object. */
  readonly definition: unknown;
  /** The object's comment (`COMMENT ON`), when it has one. */
  readonly comment?: string;
}

export interface SnapshotContext {
  readonly dialect: Dialect;
  /** The key of a declared object (a table, view or schema object). */
  readonly keyOf: (object: WeakKey) => string;
  /** The key of the table or view with this qualified name (`Table.qualifiedName`). */
  readonly relationKey: (qualifiedName: string) => string;
}

export interface Definition {
  readonly kind: string;
  readonly name: string;
  /** The Postgres schema the object lives in, if not the default one. */
  readonly namespace?: string;
  /** The object's comment (see `comment`). */
  readonly comment?: string;
  readonly snapshot: (ctx: SnapshotContext) => {
    readonly dependsOn: ReadonlyArray<string>;
    readonly definition: unknown;
  };
}

export interface SchemaObject {
  readonly [TypeId]: Definition;
}

/** An object's key: `kind:name`, or `kind:namespace.name`. */
export const key = (kind: string, name: string, namespace?: string): string =>
  `${kind}:${namespace === undefined ? name : `${namespace}.${name}`}`;

export const make = <A extends object = {}>(definition: Definition, fields?: A): A & SchemaObject =>
  // SAFETY: the object has every field of `fields`, and its definition under `TypeId`.
  ({ ...fields, [TypeId]: definition }) as A & SchemaObject;

/** Schema objects may be callable (typed Postgres functions are). */
export const isSchemaObject = (input: unknown): input is SchemaObject =>
  Predicate.hasProperty(input, TypeId);

export const get = (object: SchemaObject): Definition => object[TypeId];

export const snapshot = (object: SchemaObject, ctx: SnapshotContext): ObjectSnapshot => {
  const definition = get(object);
  return {
    kind: definition.kind,
    name: definition.name,
    ...definedKeys({ namespace: definition.namespace }),
    ...definition.snapshot(ctx),
    ...definedKeys({ comment: definition.comment }),
  };
};

/** A schema object that is also a function, such as a callable SQL function. */
const isCallable = <A>(input: A): input is A & ((...args: ReadonlyArray<unknown>) => unknown) =>
  Predicate.isFunction(input);

/**
 * The same object with a comment (`COMMENT ON ...` on Postgres), or with
 * none for `undefined`. The migrator sets it after creating the object and
 * changes it in place. SQLite keeps no comments: there it is left out.
 */
export const withComment = <O extends SchemaObject>(object: O, text?: string): O => {
  const definition: Definition = definedKeys({ ...get(object), comment: text });
  if (isCallable(object)) {
    const copy = (...args: ReadonlyArray<unknown>): unknown => object(...args);
    return Object.assign(copy, object, { [TypeId]: definition });
  }
  return { ...object, [TypeId]: definition };
};

const list = (sql: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  Predicate.isString(sql) ? [sql] : sql;

/**
 * Any object you can write the SQL for: an extension, a policy, a
 * sequence... It is recreated (drop, then create) whenever its SQL changes.
 *
 *     const trgm = SchemaObject.raw("pg_trgm", {
 *       create: "CREATE EXTENSION IF NOT EXISTS pg_trgm",
 *       drop: "DROP EXTENSION IF EXISTS pg_trgm",
 *     })
 */
export const raw = (
  name: string,
  options: {
    readonly create: string | ReadonlyArray<string>;
    readonly drop: string | ReadonlyArray<string>;
    readonly dependsOn?: ReadonlyArray<object>;
  },
): SchemaObject =>
  make({
    kind: "raw",
    name,
    snapshot: (ctx) => ({
      dependsOn: (options.dependsOn ?? []).map(ctx.keyOf),
      definition: { create: list(options.create), drop: list(options.drop) },
    }),
  });
