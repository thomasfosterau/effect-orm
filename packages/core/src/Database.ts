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
import type * as Client from "./Client.ts";
import * as Option from "effect/Option";
import type * as Requirement from "./Requirement.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import type { ViewTypeId } from "./View.ts";

export const TypeId: unique symbol = Symbol.for("effect-orm/Database");
export type TypeId = typeof TypeId;

/** Tables, views and other schema objects, keyed however you like. */
export type Objects = Record<string, object>;

type TablesOf<O> = { readonly [K in keyof O as O[K] extends Table.AnyTable ? K : never]: O[K] };

export interface Database<Name extends string, O extends Objects, E = never, R = never> {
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
export type TableNames<D extends AnyDatabase> = {
  [K in keyof D["tables"]]: D["tables"][K] extends Table.AnyTable
    ? Table.SqlName<D["tables"][K]>
    : never;
}[keyof D["tables"]];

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
      : `${Describe<O[K], K>} needs extension "${M}". Declare it in the database: Database.make(name, { ${M}: Extension.make("${M}"), ... }).`
    : never;
}[keyof O];

/**
 * Fails to type check unless every table and index of `O` has what it
 * needs (see `Table.Requirements`) from the objects declared beside it.
 */
export type Covered<O extends Objects> = [Exclude<Needs<O[keyof O]>, Provided<O>>] extends [never]
  ? unknown
  : Uncovered<O>;

export const make = <const Name extends string, const O extends Objects>(
  name: Name,
  objects: O & Covered<O>,
): Database<Name, O> => {
  const seen = new Set<string>();
  const tables: Record<string, Table.AnyTable> = {};
  for (const [key, object] of Object.entries(objects)) {
    let id: string;
    if (Table.isTable(object)) {
      const m = Table.meta(object);
      if (m.name !== m.sqlName) {
        throw new Error(`Database "${name}": declare "${m.sqlName}", not its alias "${m.name}"`);
      }
      tables[key] = object;
      id = `relation:${Table.qualifiedName(object)}`;
    } else if (SchemaObject.isSchemaObject(object)) {
      const o = SchemaObject.get(object);
      id = `${o.kind}:${o.namespace === undefined ? o.name : `${o.namespace}.${o.name}`}`;
    } else {
      throw new Error(`Database "${name}": "${key}" is not a table or schema object`);
    }
    if (seen.has(id)) throw new Error(`Database "${name}": ${id} is declared twice`);
    seen.add(id);
  }
  return withSteps(name, objects, tables as TablesOf<O>, []);
};

const withSteps = <Name extends string, O extends Objects, E, R>(
  name: Name,
  objects: O,
  tables: TablesOf<O>,
  steps: ReadonlyArray<Step>,
): Database<Name, O, E, R> => ({
  [TypeId]: TypeId,
  [StepsTypeId]: { _E: () => undefined as never, _R: () => undefined as never },
  name,
  objects,
  tables,
  steps,
});

/**
 * Declare the next version of a database, with a step that moves the data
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
  objects: O2 & Covered<O2>,
  step: (
    from: Client.Client<Database<Name, O>>,
    to: Client.Client<Database<Name, O2>>,
  ) => Effect.Effect<unknown, E2, R2>,
): Database<Name, O2, E | E2, R | R2> => {
  const after = make<Name, O2>(previous.name, objects);
  const before = withSteps(previous.name, previous.objects, previous.tables, []);
  return withSteps<Name, O2, E | E2, R | R2>(previous.name, objects, after.tables, [
    ...previous.steps,
    // SAFETY: a step is only called with clients for its `before` and `after`.
    { before, after, run: step as unknown as Step["run"] },
  ]);
};

/**
 * Some table or view of `D`, its name known only at run time. Every builder
 * of a client for `D` accepts it; rows and values are untyped.
 */
export type AnyTableOf<D extends AnyDatabase> = Table.AnyTable & {
  readonly [Table.TableTypeId]: Table.TableMeta<
    string,
    Record<string, Table.AnyColumn>,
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
  const tables = database.tables as Record<string, Table.AnyTable>;
  const byKey = Object.hasOwn(tables, name) ? tables[name] : undefined;
  return Option.fromUndefinedOr(
    (byKey ?? Object.values(tables).find((t) => Table.meta(t).sqlName === name)) as
      | AnyTableOf<D>
      | undefined,
  );
};

export const isDatabase = (u: unknown): u is AnyDatabase =>
  typeof u === "object" && u !== null && TypeId in u;
