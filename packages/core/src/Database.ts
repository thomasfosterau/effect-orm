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
 *     const app = Database.make("app", { users: usersV1, posts }).pipe(
 *       Database.add("split-name", { users }, {
 *         drops: ["users.name"],
 *         run: (from, to) =>
 *           to.update(users).set({ firstName: sql`split_part(${usersV1.name}, ' ', 1)` }).all(),
 *       }),
 *     )
 */
import type * as Effect from "effect/Effect";
import type * as HashSet from "effect/HashSet";
import * as Array from "effect/Array";
import * as MutableHashSet from "effect/MutableHashSet";
import { DeclarationError } from "./DeclarationError.ts";
import * as Version from "./internal/version.ts";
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

type Run = (from: unknown, to: unknown) => Effect.Effect<unknown, unknown, unknown>;

/** One step of a database's version chain. */
export interface Step {
  /** The version's name, which databases record. None for a step added without one. */
  readonly name: Option.Option<string>;
  /** The version before the step. */
  readonly before: AnyDatabase;
  /** The version after it. */
  readonly after: AnyDatabase;
  /** Called with a `Client` for `before` and one for `after`. */
  readonly run: Option.Option<Run>;
  /** The tables and columns the version renames. */
  readonly renames: ReadonlyArray<Version.Rename>;
  /** @internal The losses the version declares. */
  readonly accepts: HashSet.HashSet<string>;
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

const isGroup = (input: unknown): input is Group<any> =>
  Predicate.isObjectOrArray(input) && GroupTypeId in input;

const flatten = (items: ReadonlyArray<unknown>): globalThis.Array<Declarable> =>
  // SAFETY: `make`'s types admit only tables, schema objects and groups of them.
  items.flatMap((item) => (isGroup(item) ? flatten(item.objects) : [item as Declarable]));

const keyOf = (object: unknown): string => {
  if (Table.isTable(object)) return Table.qualifiedName(object);
  if (SchemaObject.isSchemaObject(object)) {
    const definition = SchemaObject.get(object);
    return SchemaObject.key(definition.kind, definition.name, definition.namespace);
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
        flatten(args).map((declarable) => {
          const key = keyOf(declarable);
          return [
            Table.isTable(declarable) && !key.includes(".") ? Table.meta(declarable).sqlName : key,
            declarable,
          ];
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
      const tableMeta = Table.meta(object);
      if (tableMeta.name !== tableMeta.sqlName) {
        throw new DeclarationError({
          message: `Database "${name}": declare "${tableMeta.sqlName}", not its alias "${tableMeta.name}"`,
        });
      }
      tables[key] = object;
      id = `relation:${Table.qualifiedName(object)}`;
    } else if (SchemaObject.isSchemaObject(object)) {
      const definition = SchemaObject.get(object);
      id = `${definition.kind}:${definition.namespace === undefined ? definition.name : `${definition.namespace}.${definition.name}`}`;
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

type TableTarget<X> = X extends Table.AnyTable
  ? Table.SqlName<X> | `${Table.SqlName<X>}.${keyof Table.Columns<X> & string}`
  : never;

/**
 * A table (`"users"`), one of its columns (`"users.email"`, by its key), or
 * any other object by its kind and name (`"index:users_by_email"`). Tables go
 * by their SQL name; `"table:core.users"` names one in a Postgres schema.
 */
export type Target<O extends Objects> = TableTarget<O[keyof O]> | `${string}:${string}`;

/** What `renames` takes: every target, for completion, and nothing else among `N`'s keys. */
type Renames<O extends Objects, N> = { readonly [K in Target<O>]?: string } & {
  readonly [K in Exclude<keyof N, Target<O>>]: never;
};

type KeepOthers<X, Gone> = X extends Table.AnyTable
  ? Table.SqlName<X> extends Gone
    ? never
    : X
  : X;

type TableNamesOf<O> = Table.SqlName<Extract<O[keyof O], Table.AnyTable>>;

type Merge<O, O2, Gone> = string extends keyof O | keyof O2
  ? { readonly [key: string]: Extract<KeepOthers<O[keyof O], Gone> | O2[keyof O2], Declarable> }
  : {
      readonly [
        K in keyof O | keyof O2 as K extends keyof O2
          ? K
          : [KeepOthers<O[K & keyof O], Gone>] extends [never]
            ? never
            : K
      ]: K extends keyof O2 ? O2[K] : K extends keyof O ? O[K] : never;
    };

/**
 * The objects after a version: those before it, without the ones it drops
 * (`D`) or renames (`N`), and with the ones it lists (`O2`) in place of any
 * of the same name.
 */
export type Next<O extends Objects, O2 extends Objects, D extends ReadonlyArray<string>, N> =
  Merge<O, O2, TableNamesOf<O2> | D[number] | keyof N> extends infer M extends Objects ? M : never;

/** Fails to type check when a listed object needs an extension no version declares. */
type VersionCovered<O extends Objects, O2 extends Objects> = [
  Exclude<Needs<O2[keyof O2]>, Provided<O> | Provided<O2>>,
] extends [never]
  ? unknown
  : Uncovered<O2>;

/** What a named version changes besides the objects it lists. */
export interface VersionOptions<
  Name extends string,
  O extends Objects,
  O2 extends Objects,
  D extends ReadonlyArray<string>,
  N,
  E,
  R,
> {
  /**
   * What the version removes: whole objects, and columns their table no
   * longer has. Only what is named here is dropped without
   * `allowDestructive`.
   */
  readonly drops?: D & ReadonlyArray<Target<O>>;
  /**
   * Columns (or objects) whose change may not keep every value, such as
   * `double precision` to `integer`, that are fine to change all the same.
   */
  readonly lossy?: ReadonlyArray<Target<O>>;
  /**
   * Tables and columns that keep their rows under another name, from the old
   * one: `{ "users.name": "fullName" }` (a column's key) or
   * `{ users: "accounts" }`. They are renamed before `run`, so `run` reads
   * them by their new names, through `to`.
   */
  readonly renames?: N & Renames<O, N>;
  /** Moves the data, between the DDL that adds to the schema and the DDL that takes from it. */
  readonly run?: (
    from: Client.Client<Database<Name, O>>,
    to: Client.Client<Database<Name, Next<O, O2, D, N>>>,
  ) => Effect.Effect<unknown, E, R>;
}

interface Add {
  /**
   * Declare the next version of a database: its name, the objects that are
   * new or changed (the rest carry over), and what it drops, renames and
   * moves. A database records the names of the versions it has run, and a
   * migrator runs the ones it hasn't, each once, in the migration's
   * transaction. So don't rename, reorder or change a version once a database
   * you keep has run it: add another.
   *
   *     const app = Database.make("app", { users: usersV1, posts }).pipe(
   *       Database.add("split-name", { users: usersV2 }, {
   *         drops: ["users.name"],
   *         run: (from, to) => splitNames(from, to), // typed against both versions
   *       }),
   *       Database.add("full-handle", { users }, { renames: { "users.handle": "username" } }),
   *     )
   */
  <
    Name extends string,
    O extends Objects,
    E,
    R,
    const O2 extends Objects,
    const D extends ReadonlyArray<string> = [],
    const N = {},
    E2 = never,
    R2 = never,
  >(
    name: string,
    objects: O2 & VersionCovered<O, O2>,
    options?: VersionOptions<Name, O, O2, D, N, E2, R2>,
  ): (previous: Database<Name, O, E, R>) => Database<Name, Next<O, O2, D, N>, E | E2, R | R2>;
  <
    Name extends string,
    O extends Objects,
    E,
    R,
    const O2 extends Objects,
    const D extends ReadonlyArray<string> = [],
    const N = {},
    E2 = never,
    R2 = never,
  >(
    previous: Database<Name, O, E, R>,
    name: string,
    objects: O2 & VersionCovered<O, O2>,
    options?: VersionOptions<Name, O, O2, D, N, E2, R2>,
  ): Database<Name, Next<O, O2, D, N>, E | E2, R | R2>;
  /**
   * Declare the next version without a name: all of its objects (or a
   * database built with `pipe`), and a step that moves the data. Databases
   * record such a step by its position in the chain, so two branches that
   * each add one clash. Prefer a named version, which can follow these.
   */
  <Name extends string, O extends Objects, E, R, const O2 extends Objects, E2 = never, R2 = never>(
    previous: Database<Name, O, E, R>,
    objects: (O2 & Covered<O2>) | Database<Name, O2>,
    step: (
      from: Client.Client<Database<Name, O>>,
      to: Client.Client<Database<Name, O2>>,
    ) => Effect.Effect<unknown, E2, R2>,
  ): Database<Name, O2, E | E2, R | R2>;
}

/** `previous`, one version on. */
const append = (
  previous: AnyDatabase,
  objects: Objects,
  step: Pick<Step, "name" | "run" | "renames" | "accepts">,
): AnyDatabase => {
  const after = fromRecord(previous.name, objects);
  const before = withSteps(previous.name, previous.objects, previous.tables, []);
  return withSteps(previous.name, objects, after.tables, [
    ...previous.steps,
    { ...step, before, after },
  ]);
};

const addUnnamed = (
  previous: AnyDatabase,
  next: Objects | AnyDatabase,
  run: Step["run"],
): AnyDatabase => {
  if (TypeId in next && next.name !== previous.name)
    throw new DeclarationError({
      message: `Database.add: "${next.name}" is not a version of "${previous.name}"`,
    });
  if (previous.steps.some((step) => Option.isSome(step.name)))
    throw new DeclarationError({
      message: `Database.add: "${previous.name}" has named versions, so name this one too`,
    });
  return append(previous, TypeId in next ? next.objects : next, {
    name: Option.none(),
    run,
    renames: [],
    accepts: Version.noLosses,
  });
};

interface NamedOptions extends Version.Changes {
  readonly run?: Run;
}

const addNamed = (
  previous: AnyDatabase,
  name: string,
  objects: Objects,
  options: NamedOptions = {},
): AnyDatabase => {
  const label = `Database "${previous.name}", version "${name}"`;
  if (name === "") throw new DeclarationError({ message: `${label}: a version needs a name` });
  if (previous.steps.some((step) => Option.contains(step.name, name)))
    throw new DeclarationError({ message: `${label}: an earlier version has the same name` });
  const next = Version.resolve(
    label,
    previous.objects,
    fromRecord(previous.name, objects).objects,
    options,
  );
  return append(previous, next.objects, {
    name: Option.some(name),
    run: Option.fromUndefinedOr(options.run),
    renames: next.renames,
    accepts: next.accepts,
  });
};

type AddNamed = readonly [name: string, objects: Objects, options?: NamedOptions];

type AddAfter =
  | readonly [previous: AnyDatabase, ...AddNamed]
  | readonly [previous: AnyDatabase, next: Objects | AnyDatabase, run: Run];

const isNamed = (args: ReadonlyArray<unknown>): args is AddNamed => Predicate.isString(args[0]);

export const add: Add = (...args: ReadonlyArray<unknown>): any => {
  if (isNamed(args)) return (previous: AnyDatabase) => addNamed(previous, ...args);
  // SAFETY: the overloads that don't start with a name start with a database.
  const [previous, ...rest] = args as AddAfter;
  return isNamed(rest)
    ? addNamed(previous, ...rest)
    : addUnnamed(previous, rest[0], Option.some(rest[1]));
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
    byKey ?? Record.values(tables).find((value) => Table.meta(value).sqlName === name),
  );
};

export const isDatabase = (input: unknown): input is AnyDatabase =>
  Predicate.isObjectOrArray(input) && TypeId in input;
