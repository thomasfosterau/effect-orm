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
import type { SqlError } from "effect/sql/SqlError";
import type { Requirement } from "@thomasfosterau/effect-orm";
import { Database, SchemaObject } from "@thomasfosterau/effect-orm";

/** Where a loadable extension's shared library is, for `sqlite3_load_extension`. */
export interface Load {
  /**
   * The library's path, with or without its suffix (`.so`, `.dylib`,
   * `.dll`), which SQLite adds when the path has none. A bare name is
   * looked up on the system's library path.
   */
  readonly path: string;
  /** The entry point, when it isn't the one SQLite derives from the file name. */
  readonly entryPoint?: string | undefined;
}

export interface ExtensionOptions<
  Requires extends Extension<string, any> = never,
  Members = unknown,
> {
  /**
   * How to load the extension: its library's path, or a function that finds
   * it (an npm package's `getLoadablePath`), called when the extension is
   * loaded. Leave it out for an extension compiled into SQLite.
   */
  readonly load?: string | Load | (() => string | Load) | undefined;
  /** Extensions this one needs. A database that declares it must declare them, and they load first. */
  readonly requires?: ReadonlyArray<Requires>;
  /**
   * The tables, columns and functions the extension brings, as members of
   * the extension value itself (`Fts5.extension.table(...)`). Called with
   * the extension, so its tables depend on it; `with` calls it again.
   */
  readonly members?: (extension: Extension<any, any>) => Members;
}

/**
 * An extension: a schema object that provides its name as a requirement,
 * plus the members it was made with (its tables, columns and functions).
 */
export type Extension<
  Name extends string = string,
  Deps extends string = never,
  Members = unknown,
> = ExtensionBase<Name, Deps, Members> & Members;

export interface ExtensionBase<Name extends string, Deps extends string, Members>
  extends SchemaObject.SchemaObject, Requirement.Provides<Name>, Requirement.Requires<Deps> {
  readonly name: Name;
  /** The extensions it needs (see `ExtensionOptions.requires`). */
  readonly requires: ReadonlyArray<Extension<string, any>>;
  /** Whether it is loaded from a shared library, rather than compiled into SQLite. */
  readonly loadable: boolean;
  /** Its library, resolved. `undefined` for a built-in extension. */
  readonly library: () => Load | undefined;
  /**
   * The same extension, loaded from another library:
   * `SqliteVec.extension.with({ path: "/opt/sqlite/vec0" })`.
   */
  readonly with: (load: string | Load | (() => string | Load)) => Extension<Name, Deps, Members>;
}

/** Any extension. */
export type AnyExtension = Extension<string, any, unknown>;

export const TypeId: unique symbol = Symbol.for("effect-orm/sqlite/Extension");

/** Whether `u` is a SQLite extension. */
export const isExtension = (u: unknown): u is AnyExtension =>
  typeof u === "object" && u !== null && TypeId in u;

const resolve = (load: ExtensionOptions["load"]): Load | undefined => {
  const l = typeof load === "function" ? load() : load;
  return typeof l === "string" ? { path: l } : l;
};

/**
 * An extension, by name. Give `load` for a loadable one; without it, the
 * extension is taken to be compiled into SQLite. For the well-known ones,
 * import a typed value instead (`Extensions`, `Fts5.extension`...).
 */
export const make = <
  const Name extends string,
  Requires extends Extension<string, any> = never,
  Members = unknown,
>(
  name: Name,
  options: ExtensionOptions<Requires, Members> = {},
): Extension<Name, Requires["name"], Members> => {
  const requires = options.requires ?? [];
  const extension = SchemaObject.make(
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
  ) as unknown as Extension<Name, Requires["name"], Members>;
  if (options.members) Object.assign(extension, options.members(extension));
  return extension;
};

/**
 * The extensions among `items` (extensions, or databases whose extensions to
 * take), with the ones they need, each once, needed ones first.
 */
export const collect = (
  ...items: ReadonlyArray<AnyExtension | Database.AnyDatabase>
): ReadonlyArray<AnyExtension> => {
  const out: Array<AnyExtension> = [];
  const seen = new Set<string>();
  const visit = (e: AnyExtension) => {
    if (seen.has(e.name)) return;
    seen.add(e.name);
    e.requires.forEach(visit);
    out.push(e);
  };
  for (const item of items) {
    if (Database.isDatabase(item)) {
      for (const o of Object.values(item.objects)) if (isExtension(o)) visit(o);
    } else visit(item);
  }
  return out;
};

/** A client that can load extensions, such as `SqliteClient` of `@effect/sql-sqlite-node`. */
export interface Loader {
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>;
}

const loaded = new WeakMap<Loader, Set<string>>();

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
    (e) =>
      Effect.suspend((): Effect.Effect<void, SqlError> => {
        const library = e.library();
        if (library === undefined) return Effect.void;
        if (library.entryPoint !== undefined) {
          return Effect.die(
            new Error(
              `Extension "${e.name}" has entry point ${library.entryPoint}, which @effect/sql-sqlite-node can't pass to sqlite3_load_extension`,
            ),
          );
        }
        let done = loaded.get(client);
        if (!done) loaded.set(client, (done = new Set()));
        const paths = done;
        if (paths.has(library.path)) return Effect.void;
        return client
          .loadExtension(library.path)
          .pipe(Effect.tap(() => Effect.sync(() => paths.add(library.path))));
      }),
    { discard: true },
  );
