/**
 * Database declarations.
 *
 * A database is a name plus the schema objects that live in it: tables,
 * views, indexes, and whatever else a dialect offers (enum types, functions,
 * triggers...). Declaring one lets a program talk to several databases
 * without mixing their tables up:
 *
 *     export const app = Database.make("app", { users, posts, publishedPosts, usersByEmail })
 *     export const analytics = Database.make("analytics", { events })
 *
 * A `Client` (see `Client.ts`) is built from one or more declarations and
 * routes each query to the database that declares its table. Migrators
 * track schema state per declared database.
 *
 * When a change needs data moved, not just DDL, `add` appends a version
 * with a step that runs once per database, between the DDL that makes room
 * for the new shape and the DDL that finishes it:
 *
 *     const v1 = Database.make("app", { users })
 *     const app = Database.add(v1, { users: usersV2 }, (from, to) =>
 *       to.update(usersV2).set({ firstName: sql`split_part(${users.name}, ' ', 1)` }).all(),
 *     )
 */
import type * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as MutableHashSet from "effect/MutableHashSet";
import { DeclarationError } from "./DeclarationError.ts";
import type * as Client from "./Client.ts";
import * as Option from "effect/Option";
import { type Pipeable, pipeArguments } from "effect/Pipeable";
import type * as Requirement from "./Requirement.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import type { ViewTypeId } from "./View.ts";
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";

export const TypeId: unique symbol = Symbol.for("effect-orm/Database");
export type TypeId = typeof TypeId;

/** Tables, views and other schema objects, keyed however you like. */
export type Objects = globalThis.Record<string, Declarable>;

// For `Members<X>` (variadic `make`), the one index signature holds the tables among `X`.
type TablesOf<O> = {
  readonly [K in keyof O as [Extract<O[K], Table.AnyTable>] extends [never] ? never : K]: Extract<
    O[K],
    Table.AnyTable
  >;
};

export interface Database<
  Name extends string,
  O extends Objects,
  E = never,
  R = never,
> extends Pipeable {
  readonly [TypeId]: TypeId;
  readonly name: Name;
  /** Everything declared in the database. */
  readonly objects: O;
  /** The tables and views among `objects`. */
  readonly tables: TablesOf<O>;
  /** The versions before this one, oldest first, with the step from each to the next. */
  readonly steps: ReadonlyArray<Step>;
  /** The errors and requirements of the steps, for the migrator's type. */
  readonly [StepsTypeId]: { readonly _E: () => E; readonly _R: () => R };
}

export const StepsTypeId: unique symbol = Symbol.for("effect-orm/Database/Steps");
export type StepsTypeId = typeof StepsTypeId;

/** One step of a database's version chain. */
export interface Step {
  /** The version before the step. */
  readonly before: AnyDatabase;
  /** The version after it. */
  readonly after: AnyDatabase;
  /** Called with a `Client` for `before` and one for `after`. */
  readonly run: (from: unknown, to: unknown) => Effect.Effect<unknown, unknown, unknown>;
}

export type AnyDatabase = Database<string, Objects, any, any>;

/** The errors a database's steps can fail with. */
export type StepError<D extends AnyDatabase> =
  D extends Database<any, any, infer E, any> ? E : never;

/** The services a database's steps need. */
export type StepContext<D extends AnyDatabase> =
  D extends Database<any, any, any, infer R> ? R : never;

/** The SQL names of every table and view in `D` (aliases share their table's name). */
export type TableNames<D extends AnyDatabase> = Table.SqlName<
  Extract<D["objects"][keyof D["objects"]], Table.AnyTable>
>;

/** The databases among `Dbs` that declare `T`. */
export type Owning<T extends Table.AnyTable, Dbs extends AnyDatabase> = Dbs extends AnyDatabase
  ? Table.SqlName<T> extends TableNames<Dbs>
    ? Dbs
    : never
  : never;

type IsUnion<U, A = U> = U extends unknown ? ([A] extends [U] ? false : true) : never;

/** Fails to type check unless exactly one of `Dbs` declares `T`. */
export type Routable<T extends Table.AnyTable, Dbs extends AnyDatabase> = [Owning<T, Dbs>] extends [
  never,
]
  ? `Table "${Table.SqlName<T>}" is not part of database "${Dbs["name"]}".`
  : IsUnion<Owning<T, Dbs>> extends true
    ? `Table "${Table.SqlName<T>}" is declared in more than one database. Use client.databases.${Owning<T, Dbs>["name"]}.`
    : unknown;

/** Like `Routable`, and also rejects views. */
export type Writable<T extends Table.AnyTable, Dbs extends AnyDatabase> = T extends {
  readonly [ViewTypeId]: unknown;
}
  ? `"${Table.SqlName<T>}" is a view, which cannot be written to.`
  : Routable<T, Dbs>;

/** What the objects of `O` provide, e.g. the extensions declared among them. */
export type Provided<O extends Objects> = Requirement.ProvidedBy<O[keyof O]>;

type Needs<A> = A extends Table.AnyTable ? Table.Requirements<A> : Requirement.Of<A>;

type Describe<A, K> = A extends Table.AnyTable ? `Table "${Table.SqlName<A>}"` : `"${K & string}"`;

/** One message per object of `O` that needs something `O` does not provide. */
export type Uncovered<O extends Objects> = {
  [K in keyof O]: Exclude<Needs<O[K]>, Provided<O>> extends infer M extends string
    ? [M] extends [never]
      ? never
      : `${Describe<O[K], K>} needs extension "${M}". Declare the extension in the same Database.make.`
    : never;
}[keyof O];

/**
 * Fails to type check unless every table and index of `O` has what it
 * needs (see `Table.Requirements`) from the objects declared beside it.
 */
export type Covered<O extends Objects> = [Exclude<Needs<O[keyof O]>, Provided<O>>] extends [never]
  ? unknown
  : Uncovered<O>;

export const GroupTypeId: unique symbol = Symbol.for("effect-orm/Database/Group");
export type GroupTypeId = typeof GroupTypeId;

/** Something a database can declare: a table, a view, or any schema object. */
export type Declarable = Table.AnyTable | SchemaObject.SchemaObject;

/**
 * Schema objects declared together, such as one domain's tables, indexes and
 * the extensions they need. Pass groups to `make` (or to other groups) like
 * single objects; they are flattened.
 */
export interface Group<out X extends Declarable = Declarable> extends Pipeable {
  readonly [GroupTypeId]: GroupTypeId;
  readonly objects: ReadonlyArray<X>;
}

/** A table, schema object or group, as `make` and `group` take them. */
export type Item = Declarable | Group<any>;

/** The objects of `X`, with groups flattened. */
export type Flatten<X> = X extends Group<infer I> ? I : X;

/**
 * The objects of a database declared with `make(name, ...items)`, keyed by
 * name at run time. An index signature rather than a mapped type: it keeps
 * type checking linear in the number of objects.
 */
export interface Members<out X> {
  readonly [key: string]: X;
}

type ItemCovered<X, P> = [Exclude<Needs<Flatten<X>>, P>] extends [infer M extends string]
  ? [M] extends [never]
    ? unknown
    : `${X extends Table.AnyTable ? `Table "${Table.SqlName<X>}"` : X extends Group<any> ? "A table or index in this group" : "This object"} needs extension "${M}". Declare the extension in the same Database.make.`
  : unknown;

/** Each item, or a message naming what it needs that no item provides. */
export type CheckItems<I extends ReadonlyArray<Item>> = {
  readonly [K in keyof I]: I[K] & ItemCovered<I[K], Requirement.ProvidedBy<Flatten<I[number]>>>;
};

const isGroup = (u: unknown): u is Group<any> => Predicate.isObjectOrArray(u) && GroupTypeId in u;

const flatten = (items: ReadonlyArray<unknown>): globalThis.Array<Declarable> =>
  // SAFETY: `make`'s types admit only tables, schema objects and groups of them.
  items.flatMap((i) => (isGroup(i) ? flatten(i.objects) : [i as Declarable]));

const keyOf = (object: unknown): string => {
  if (Table.isTable(object)) return Table.qualifiedName(object);
  if (SchemaObject.isSchemaObject(object)) {
    const d = SchemaObject.get(object);
    return SchemaObject.key(d.kind, d.name, d.namespace);
  }
  throw new DeclarationError({ message: "Not a table or schema object" });
};

/**
 * Declare objects together, like `RpcGroup.make` or `HttpApiGroup`: one
 * domain's tables, indexes and extensions, to pass to `make` beside other
 * groups.
 *
 *     export const geo = Database.group(postgis, places, placesByLocation)
 *     export const auth = Database.group(users, sessions)
 *     const app = Database.make("app", auth, geo)
 */
export const group = <const I extends ReadonlyArray<Item>>(
  ...items: I
): Group<Flatten<I[number]>> => ({
  [GroupTypeId]: GroupTypeId,
  // SAFETY: `flatten` keeps the items' objects, so their union type.
  objects: flatten(items) as globalThis.Array<Flatten<I[number]>>,
  pipe() {
    return pipeArguments(this, arguments);
  },
});

interface Make {
  /**
   * Declare a database: its tables, views, indexes, extensions and other
   * schema objects, singly or in groups (see `group`). Each object is known
   * by its own name. Fails to type check when a table or index needs an
   * extension no item declares.
   *
   *     const app = Database.make("app", postgis, users, posts, places, postsByAuthor)
   */
  <const Name extends string, const I extends ReadonlyArray<Item>>(
    name: Name,
    ...items: CheckItems<I>
  ): Database<Name, { readonly [key: string]: Flatten<I[number]> }>;
  /**
   * A database of the objects in a record, keyed however you like, such as
   * a module of tables: `Database.make("app", schema)` after
   * `import * as schema from "./schema.ts"`.
   */
  <const Name extends string, const O extends Objects>(
    name: Name,
    // A single table or object is an item, not a record of objects.
    objects: O & Covered<O> & (O extends Item ? never : unknown),
  ): Database<Name, O>;
}

export const make: Make = (name: string, ...args: ReadonlyArray<unknown>): any => {
  const record =
    args.length === 1 &&
    !Table.isTable(args[0]) &&
    !SchemaObject.isSchemaObject(args[0]) &&
    !isGroup(args[0]);
  // SAFETY: a single argument that is no table, schema object or group is the record of objects.
  const objects: Objects = record
    ? (args[0] as Objects)
    : Record.fromEntries(
        flatten(args).map((o) => {
          const key = keyOf(o);
          return [Table.isTable(o) && !key.includes(".") ? Table.meta(o).sqlName : key, o];
        }),
      );
  return fromRecord(name, objects, record ? undefined : flatten(args).length);
};

const fromRecord = <Name extends string, O extends Objects>(
  name: Name,
  objects: O,
  count?: number,
): Database<Name, O> => {
  const seen = MutableHashSet.empty<string>();
  const tables: globalThis.Record<string, Table.AnyTable> = {};
  Array.forEach(Record.toEntries(objects), ([key, object]) => {
    let id: string;
    if (Table.isTable(object)) {
      const m = Table.meta(object);
      if (m.name !== m.sqlName) {
        throw new DeclarationError({
          message: `Database "${name}": declare "${m.sqlName}", not its alias "${m.name}"`,
        });
      }
      tables[key] = object;
      id = `relation:${Table.qualifiedName(object)}`;
    } else if (SchemaObject.isSchemaObject(object)) {
      const o = SchemaObject.get(object);
      id = `${o.kind}:${o.namespace === undefined ? o.name : `${o.namespace}.${o.name}`}`;
    } else {
      throw new DeclarationError({
        message: `Database "${name}": "${key}" is not a table or schema object`,
      });
    }
    if (MutableHashSet.has(seen, id))
      throw new DeclarationError({ message: `Database "${name}": ${id} is declared twice` });
    MutableHashSet.add(seen, id);
  });
  if (count !== undefined && count !== MutableHashSet.size(seen)) {
    throw new DeclarationError({ message: `Database "${name}": an object is declared twice` });
  }
  // SAFETY: `tables` holds every table of `objects`, by key, as `TablesOf<O>` keys them.
  return withSteps(name, objects, tables as TablesOf<O>, []);
};

const withSteps = <Name extends string, O extends Objects, E, R>(
  name: Name,
  objects: O,
  tables: TablesOf<O>,
  steps: ReadonlyArray<Step>,
): Database<Name, O, E, R> => ({
  [TypeId]: TypeId,
  // SAFETY: the error and requirement types are phantoms: nothing calls them at run time.
  [StepsTypeId]: { _E: () => undefined as never, _R: () => undefined as never },
  name,
  objects,
  tables,
  steps,
  pipe() {
    return pipeArguments(this, arguments);
  },
});

/**
 * Declare the next version of a database (its objects, or a database built
 * with `pipe`), with a step that moves the data
 * from the previous version's shape to the next. A migrator runs it once per
 * database, in the migration's transaction: after the DDL that adds the next
 * version's tables and columns (new `NOT NULL` columns still nullable),
 * before the DDL that drops, tightens and changes them. `from` and `to` are
 * clients typed against the two versions, over the migration's connection.
 */
export const add = <
  Name extends string,
  O extends Objects,
  E,
  R,
  const O2 extends Objects,
  E2 = never,
  R2 = never,
>(
  previous: Database<Name, O, E, R>,
  objects: (O2 & Covered<O2>) | Database<Name, O2>,
  step: (
    from: Client.Client<Database<Name, O>>,
    to: Client.Client<Database<Name, O2>>,
  ) => Effect.Effect<unknown, E2, R2>,
): Database<Name, O2, E | E2, R | R2> => {
  if (TypeId in objects) {
    if (objects.name !== previous.name) {
      throw new DeclarationError({
        message: `Database.add: "${objects.name}" is not a version of "${previous.name}"`,
      });
    }
    objects = objects.objects;
  }
  const after = fromRecord<Name, O2>(previous.name, objects);
  const before = withSteps(previous.name, previous.objects, previous.tables, []);
  return withSteps<Name, O2, E | E2, R | R2>(previous.name, objects, after.tables, [
    ...previous.steps,
    // SAFETY: a step is only called with clients for its `before` and `after`.
    { before, after, run: step as Step["run"] },
  ]);
};

/**
 * Some table or view of `D`, its name known only at run time. Every builder
 * of a client for `D` accepts it; rows and values are untyped.
 */
export type AnyTableOf<D extends AnyDatabase> = Table.AnyTable & {
  readonly [Table.TableTypeId]: Table.TableMeta<
    string,
    globalThis.Record<string, Table.AnyColumn>,
    TableNames<D>
  >;
};

/**
 * Look up a table or view of `database` by its key in the declaration or its
 * SQL name, for code that only knows names at run time (e.g. an auth
 * library's adapter). Pair it with `Table.column`.
 *
 *     const users = Option.getOrThrow(Database.table(app, "users"))
 *     db.select().from(users).where(eq(Option.getOrThrow(Table.column(users, "email")), email))
 */
export const table = <D extends AnyDatabase>(
  database: D,
  name: string,
): Option.Option<AnyTableOf<D>> => {
  // SAFETY: a database's tables are tables, by key.
  const tables = database.tables as globalThis.Record<string, Table.AnyTable>;
  const byKey = Object.hasOwn(tables, name) ? tables[name] : undefined;
  return Option.fromUndefinedOr(
    byKey ?? Record.values(tables).find((t) => Table.meta(t).sqlName === name),
  );
};

export const isDatabase = (u: unknown): u is AnyDatabase =>
  Predicate.isObjectOrArray(u) && TypeId in u;
