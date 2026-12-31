/**
 * SQLite extensions, declared beside the tables that need them.
 *
 * SQLite has no `CREATE EXTENSION`: an extension is either compiled into
 * the SQLite library (FTS5, R*Tree, Geopoly, the math functions...) or a
 * shared library loaded into each connection (sqlite-vec, sqlean,
 * spellfix1...). Either way, declare the extension in the database:
 *
 *     const app = Database.make("app", Fts5.extension, SqliteVec.extension, posts, postsSearch)
 *
 * - `Database.make` fails to type check when a table needs an extension the
 *   database doesn't declare (an FTS5 table needs `Fts5.extension`).
 * - `Sqlite.layer({ filename, extensions: app })` loads the database's
 *   loadable extensions into the connection when it opens, and the migrator
 *   loads them before it creates their virtual tables.
 * - A built-in extension loads nothing: declaring it only records that the
 *   database relies on it.
 *
 * Well-known extensions are typed values: an extension with functions and
 * tables of its own lives in its own module as `extension`
 * (`Fts5.extension`, `SqliteVec.extension`), and the plain ones are in
 * `Extensions`. Any other extension is `Extension.make`:
 *
 *     const mine = Extension.make("my_ext", { load: "./lib/my_ext" })
 *     const vec = SqliteVec.extension.with({ path: "/opt/sqlite/vec0" })
 */
import * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import type { SqlError } from "effect/sql/SqlError";
import { Requirement } from "@thomasfosterau/effect-orm";
import { Database, SchemaObject } from "@thomasfosterau/effect-orm";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

/** Where a loadable extension's shared library is, for `sqlite3_load_extension`. */
export interface Load {
  /**
   * The library's path, with or without its suffix (`.so`, `.dylib`,
   * `.dll`), which SQLite adds when the path has none. A bare name is
   * looked up on the system's library path.
   */
  readonly path: string;
  /** The entry point, when it isn't the one SQLite derives from the file name. */
  readonly entryPoint?: string;
}

export interface ExtensionOptions<Requires extends Extension<string, any> = never> {
  /**
   * How to load the extension: its library's path, or a function that finds
   * it (an npm package's `getLoadablePath`), called when the extension is
   * loaded. Leave it out for an extension compiled into SQLite.
   */
  readonly load?: string | Load | (() => string | Load);
  /** Extensions this one needs. A database that declares it must declare them, and they load first. */
  readonly requires?: ReadonlyArray<Requires>;
}

/**
 * An extension: a schema object that provides its name as a requirement.
 * Its functions, tables and column types are not members of this value:
 * they live in the extension's module (`Fts5.match`, `SqliteVec.knn`).
 */
export interface Extension<Name extends string = string, Deps extends string = never>
  extends SchemaObject.SchemaObject, Requirement.Provides<Name>, Requirement.Requires<Deps> {
  readonly name: Name;
  /** The extensions it needs (see `ExtensionOptions.requires`). */
  readonly requires: ReadonlyArray<Extension<string, any>>;
  /** Whether it is loaded from a shared library, rather than compiled into SQLite. */
  readonly loadable: boolean;
  /** Its library, resolved. `Option.none()` for a built-in extension. */
  readonly library: () => Option.Option<Load>;
  /**
   * The same extension, loaded from another library:
   * `SqliteVec.extension.with({ path: "/opt/sqlite/vec0" })`.
   */
  readonly with: (load: string | Load | (() => string | Load)) => Extension<Name, Deps>;
}

/** Any extension. */
export type AnyExtension = Extension<string, any>;

export const TypeId: unique symbol = Symbol.for("effect-orm/sqlite/Extension");

/** Whether `input` is a SQLite extension. */
export const isExtension = (input: unknown): input is AnyExtension =>
  Predicate.isObjectOrArray(input) && TypeId in input;

const resolve = (load: ExtensionOptions["load"]): Option.Option<Load> =>
  Option.map(Option.fromUndefinedOr(load), (given) => {
    const currentGiven = Predicate.isFunction(given) ? given() : given;
    return Predicate.isString(currentGiven) ? { path: currentGiven } : currentGiven;
  });

/**
 * An extension, by name. Give `load` for a loadable one; without it, the
 * extension is taken to be compiled into SQLite. For the well-known ones,
 * import a typed value instead (`Extensions`, `Fts5.extension`...).
 */
export const make = <const Name extends string, Requires extends Extension<string, any> = never>(
  name: Name,
  options: ExtensionOptions<Requires> = {},
): Extension<Name, Requires["name"]> => {
  const requires = options.requires ?? [];
  return Requirement.providing<Name>()(
    Requirement.needing<Requires["name"]>()(
      SchemaObject.make(
        {
          kind: "extension",
          name,
          // Loading is per connection, not part of the schema: the snapshot only
          // records that the database relies on the extension.
          snapshot: (ctx) => ({ dependsOn: requires.map(ctx.keyOf), definition: {} }),
        },
        {
          [TypeId]: TypeId,
          name,
          requires,
          loadable: options.load !== undefined,
          library: () => resolve(options.load),
          with: (load: string | Load | (() => string | Load)) => make(name, { ...options, load }),
        },
      ),
    ),
  );
};

/**
 * The extensions among `items` (extensions, or databases whose extensions to
 * take), with the ones they need, each once, needed ones first.
 */
export const collect = (
  ...items: ReadonlyArray<AnyExtension | Database.AnyDatabase>
): ReadonlyArray<AnyExtension> => {
  const out: globalThis.Array<AnyExtension> = [];
  const seen = MutableHashSet.empty<string>();
  const visit = (anyExtension: AnyExtension) => {
    if (MutableHashSet.has(seen, anyExtension.name)) return;
    MutableHashSet.add(seen, anyExtension.name);
    anyExtension.requires.forEach(visit);
    out.push(anyExtension);
  };
  Array.forEach(items, (item) => {
    if (Database.isDatabase(item)) {
      Array.forEach(Record.values(item.objects), (value) => {
        if (isExtension(value)) visit(value);
      });
    } else visit(item);
  });
  return out;
};

/** A client that can load extensions, such as `SqliteClient` of `@effect/sql-sqlite-node`. */
export interface Loader {
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>;
}

const loaded = new WeakMap<Loader, MutableHashSet.MutableHashSet<string>>();

/**
 * Load the loadable extensions among `items` (and the ones they need) into
 * `client`'s connection. Each library loads once per client; built-in
 * extensions are skipped.
 *
 * `@effect/sql-sqlite-node` takes no entry point, so an extension whose
 * entry point SQLite can't derive from its file name can't be loaded
 * through it.
 */
export const loadInto = (
  client: Loader,
  ...items: ReadonlyArray<AnyExtension | Database.AnyDatabase>
): Effect.Effect<void, SqlError> =>
  Effect.forEach(
    collect(...items),
    (anyExtension) =>
      Effect.suspend((): Effect.Effect<void, SqlError> => {
        const resolved = anyExtension.library();
        if (Option.isNone(resolved)) return Effect.void;
        const library = resolved.value;
        if (library.entryPoint !== undefined) {
          return Effect.die(
            new DeclarationError({
              message: `Extension "${anyExtension.name}" has entry point ${library.entryPoint}, which @effect/sql-sqlite-node can't pass to sqlite3_load_extension`,
            }),
          );
        }
        let done = loaded.get(client);
        if (!done) loaded.set(client, (done = MutableHashSet.empty()));
        const paths = done;
        if (MutableHashSet.has(paths, library.path)) return Effect.void;
        return client
          .loadExtension(library.path)
          .pipe(Effect.tap(() => Effect.sync(() => MutableHashSet.add(paths, library.path))));
      }),
    { concurrency: 1, discard: true },
  );
