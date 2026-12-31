import { Database, Dialect as Dialects, Snapshot } from "@thomasfosterau/effect-orm";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import { isResolved } from "alchemy/Diff";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Data from "effect/Data";
import * as Generate from "./Generate.ts";
import type { Providers } from "./Providers.ts";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Array from "effect/Array";

export type Dialect = Generate.Dialect;

/**
 * Where to find a declared database without importing it: read only at
 * plan/deploy time, so the module that declares the stack (and is often
 * imported by Workers for their bindings) doesn't build the schema.
 *
 * - `{ module, export }`: a module path relative to the current working
 *   directory, like `Drizzle.Schema`'s `schema`. `export` names the export
 *   holding the database; without it the module's only `Database` export
 *   (or its default export) is used.
 * - a function returning the database or a promise of it, such as
 *   `() => import("./schema.ts").then((m) => m.app)`.
 */
export type DatabaseSource =
  | {
      readonly module: string;
      readonly export?: string;
    }
  | (() => Database.AnyDatabase | PromiseLike<Database.AnyDatabase>);

/** A deferred {@link DatabaseSource} that could not be loaded. */
export class DatabaseSourceError extends Data.TaggedError("DatabaseSourceError")<{
  readonly source: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

const describeSource = (source: DatabaseSource) =>
  Predicate.isFunction(source)
    ? "database thunk"
    : `${source.module}${source.export !== undefined ? `#${source.export}` : ""}`;

const pickExport = (
  source: { readonly module: string; readonly export?: string },
  module: UnknownFields,
): Database.AnyDatabase => {
  const fail = (message: string): never => {
    throw new DatabaseSourceError({ source: describeSource(source), message });
  };
  if (source.export !== undefined) {
    const value = module[source.export];
    return Database.isDatabase(value)
      ? value
      : fail(`export "${source.export}" of ${source.module} is not a Database`);
  }
  const databases = Record.toEntries(module).flatMap(([name, value]) =>
    name !== "default" && Database.isDatabase(value) ? [[name, value] as const] : [],
  );
  const [only, ...others] = databases;
  if (only !== undefined && Array.isReadonlyArrayEmpty(others)) return only[1];
  if (Database.isDatabase(module.default)) return module.default;
  return fail(
    Array.isReadonlyArrayEmpty(databases)
      ? `${source.module} exports no Database`
      : `${source.module} exports ${databases.length} databases (${databases.map(([name]) => name).join(", ")}): name one with \`export\``,
  );
};

/**
 * Load a declared database from a {@link DatabaseSource}. Module paths are
 * resolved against the current working directory.
 */
export const loadDatabase = (
  source: DatabaseSource,
): Effect.Effect<Database.AnyDatabase, DatabaseSourceError> =>
  Effect.tryPromise({
    try: async () => {
      if (Predicate.isFunction(source)) {
        const database = await source();
        if (!Database.isDatabase(database)) {
          throw new DatabaseSourceError({
            source: describeSource(source),
            message: "the database thunk did not return a Database",
          });
        }
        return database;
      }
      // Imported here, not at module scope, so the stack module stays
      // loadable where `node:` builtins are not (a Worker importing it for
      // bindings).
      const [nodePath, nodeUrl] = await Promise.all([import("node:path"), import("node:url")]);
      const url = nodeUrl.pathToFileURL(nodePath.resolve(process.cwd(), source.module)).href;
      const module: unknown = await import(url);
      if (!Predicate.isObject(module)) {
        throw new DatabaseSourceError({
          source: describeSource(source),
          message: `${source.module} is not a module`,
        });
      }
      return pickExport(source, module);
    },
    catch: (cause) =>
      cause instanceof DatabaseSourceError
        ? cause
        : new DatabaseSourceError({
            source: describeSource(source),
            message: `could not load the database: ${String(cause)}`,
            cause,
          }),
  });

const isDatabaseSource = (
  database: Database.AnyDatabase | DatabaseSource,
): database is DatabaseSource => !Database.isDatabase(database);

export interface SchemaOptions {
  /**
   * The declared database, from `Database.make`, or a
   * {@link DatabaseSource} that loads it only at plan/deploy time (never
   * when the stack module is imported, as Workers do for their bindings).
   */
  readonly database: Database.AnyDatabase | DatabaseSource;
  /**
   * SQL dialect to write migrations for: `postgres` for Neon, PlanetScale
   * Postgres, Supabase, Fly Postgres...; `sqlite` for Cloudflare D1, Turso
   * and Durable Objects.
   *
   * @default "postgres"
   */
  readonly dialect?: Dialect;
  /**
   * Output directory for migrations, relative to the current working
   * directory, in drizzle-kit's v1 layout:
   * `{out}/{timestamp}_{database}/{migration.sql, snapshot.json}`.
   *
   * @default "./migrations"
   */
  readonly out?: string;
  /**
   * Generate migrations that can lose data: dropping a table or column, or
   * narrowing a column's type. Renames are not detected, so a renamed table
   * or column is a drop plus a create.
   *
   * @default false
   */
  readonly allowDestructive?: boolean;
  /**
   * Take `out` over from drizzle-kit (1.0, Postgres): when its newest
   * snapshot is drizzle-kit's, check the declaration against the state its
   * migrations left and write a baseline migration that runs nothing (see
   * `Generate.baseline`). The deploy fails if they differ; `"force"` writes
   * the baseline anyway. Once the baseline is written this does nothing, so
   * it can stay set.
   *
   * @default false
   */
  readonly baseline?: boolean | "force";
}

/** The resource's stored props: the declaration as plain JSON. */
export interface SchemaProps {
  /** Name of the declared database. */
  readonly database: string;
  readonly dialect: Dialect;
  /** `Snapshot.fromDatabase(database, dialect)`. */
  readonly snapshot: Snapshot.Snapshot;
  readonly out?: string;
  readonly allowDestructive?: boolean;
  readonly baseline?: boolean | "force";
}

export type Schema = Resource<
  "EffectOrm.Schema",
  SchemaProps,
  {
    /** Path to the migrations directory, relative to the current working directory. */
    out: string;
    /**
     * sha256 of the newest snapshot. Stable across deploys while the
     * declaration is unchanged; a change triggers an update, which writes
     * the next migration.
     */
    snapshotHash: string;
    /** Names of all migration directories under `out`, in order. */
    migrations: string[];
  },
  never,
  Providers
>;

/**
 * The `EffectOrm.Schema` resource class, taking {@link SchemaProps}. Use
 * {@link Schema} to declare one from a `Database`.
 *
 * @resource
 */
export const SchemaResource = Resource<Schema>("EffectOrm.Schema");

/**
 * A declared database's migrations, managed as an Alchemy resource: the
 * counterpart of `Drizzle.Schema` for effect-orm.
 *
 * On every deploy it diffs the declaration against the snapshot stored with
 * the newest migration under `out` and, when they differ, writes the next
 * migration (rendered by the dialect's migrator, so views, indexes, types,
 * functions and triggers are rebuilt around table changes exactly as
 * `Migrator.apply` would). Pass the resource straight to a database
 * resource's `migrations` prop and that resource applies it in the same
 * deploy:
 *
 * ```typescript
 * import * as EffectOrm from "@thomasfosterau/effect-orm-alchemy";
 * import { app } from "./src/db.ts";
 *
 * const schema = yield* EffectOrm.Schema("app-schema", { database: app });
 * const branch = yield* Neon.Branch("app-branch", { project, migrations: schema });
 *
 * const d1Schema = yield* EffectOrm.Schema("d1-schema", {
 *   database: app,
 *   dialect: "sqlite",
 *   out: "./migrations/d1",
 * });
 * const db = yield* Cloudflare.D1.Database("Db", { migrations: d1Schema });
 * ```
 *
 * To keep the stack module free of the schema (Workers that import it for
 * their bindings then never build it), pass a {@link DatabaseSource}:
 *
 * ```typescript
 * const schema = yield* EffectOrm.Schema("app-schema", {
 *   database: { module: "src/db.ts", export: "app" },
 *   // or: database: () => import("./src/db.ts").then((m) => m.app),
 * });
 * ```
 *
 * The stored props are still the snapshot, so plans and diffs are the same.
 *
 * Changes that can lose data are refused unless `allowDestructive` is set,
 * and changes the dialect cannot express fail before anything is written.
 * Removing the resource leaves the migrations folder alone: migration files
 * are meant to be checked in.
 */
export const Schema = (id: string, options: SchemaOptions) =>
  SchemaResource(id, schemaProps(options));

/**
 * The props {@link Schema} declares its resource with: plain values for a
 * `Database`, plan-time Outputs for a {@link DatabaseSource}.
 */
export const schemaProps = (options: SchemaOptions) => {
  const dialect = options.dialect ?? "postgres";
  const declare = (database: Database.AnyDatabase) => {
    if (Array.isReadonlyArrayNonEmpty(database.steps)) {
      throw new Generate.VersionStepsError({
        database: database.name,
        steps: database.steps.length,
      });
    }
    return {
      database: database.name,
      snapshot: Snapshot.fromDatabase(
        database,
        dialect === "postgres" ? Dialects.postgres : Dialects.sqlite,
      ),
    };
  };
  let declared:
    | { database: Output.Output<string, never>; snapshot: Output.Output<Snapshot.Snapshot, never> }
    | { database: string; snapshot: Snapshot.Snapshot };
  if (isDatabaseSource(options.database)) {
    // Loaded when the plan first resolves either prop, and kept. Outputs from
    // `Output.fromEffect` never run inside a deployed Worker.
    const source = options.database;
    let kept = Option.none<ReturnType<typeof declare>>();
    const loaded = Effect.suspend(() =>
      Option.match(kept, {
        onSome: Effect.succeed,
        onNone: () =>
          loadDatabase(source).pipe(
            Effect.map(declare),
            Effect.tap((data) => Effect.sync(() => (kept = Option.some(data)))),
            Effect.orDie,
          ),
      }),
    );
    declared = {
      database: Output.fromEffect(loaded.pipe(Effect.map((data) => data.database))),
      snapshot: Output.fromEffect(loaded.pipe(Effect.map((data) => data.snapshot))),
    };
  } else {
    declared = declare(options.database);
  }
  return {
    ...declared,
    dialect,
    ...definedKeys({
      out: options.out,
      allowDestructive: options.allowDestructive,
      baseline: options.baseline,
    }),
  };
};

export const SchemaProvider = () =>
  Provider.effect(
    SchemaResource,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const resolveOut = (props: SchemaProps) =>
        path.resolve(process.cwd(), props.out ?? "./migrations");
      // Stored relative to the working directory so state stays portable
      // across machines and checkouts.
      const relativeOut = (abs: string) => path.relative(process.cwd(), abs);

      const options = (props: SchemaProps): Generate.GenerateOptions =>
        definedKeys({
          database: props.database,
          snapshot: props.snapshot,
          dialect: props.dialect,
          out: resolveOut(props),
          allowDestructive: props.allowDestructive,
        });

      const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );

      return {
        // A local build artifact: nothing to enumerate.
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, output }) {
          if (!isResolved(news) || !output) return undefined;
          if (news.baseline && (yield* provide(Generate.needsBaseline(resolveOut(news))))) {
            return { action: "update" };
          }
          // Flag an update only when there is a migration to write, so
          // resources reading `schema.out` don't see an unresolved output
          // during plan and update for nothing.
          const next = yield* provide(Generate.pending(options(news)));

          return Array.isReadonlyArrayNonEmpty(next.changes) ||
            output.out !== relativeOut(resolveOut(news))
            ? { action: "update" }
            : undefined;
        }),
        read: Effect.fn(function* ({ olds, output }) {
          if (!output || !olds) return undefined;
          const out = resolveOut(olds);
          if (!(yield* fs.exists(out))) return undefined;
          const latest = yield* provide(Generate.readLatestSnapshot(out));

          return {
            out: relativeOut(out),
            snapshotHash: latest.hash,
            migrations: [...(yield* provide(Generate.listMigrations(out)))],
          };
        }),
        reconcile: Effect.fn(function* ({ news, session }) {
          if (news.baseline) {
            const baselined = yield* provide(
              Generate.baseline({
                database: news.database,
                snapshot: news.snapshot,
                out: resolveOut(news),
                force: news.baseline === "force",
              }),
            );
            if (Option.isSome(baselined.written) && Option.isSome(baselined.comparison)) {
              const value = baselined.comparison.value;
              yield* session.note(
                `Wrote baseline ${baselined.written.value} for ${news.database}, taking over from drizzle-kit` +
                  (Array.isReadonlyArrayNonEmpty(value.differences)
                    ? ` despite ${value.differences.length} differences`
                    : "") +
                  (Array.isReadonlyArrayNonEmpty(value.unchecked)
                    ? ` (${value.unchecked.length} things left unchecked)`
                    : ""),
              );
            }
          }
          const generated = yield* provide(Generate.generate(options(news)));
          if (Option.isSome(generated.written)) {
            yield* session.note(`Wrote migration ${generated.written.value} for ${news.database}`);
          }

          return {
            out: relativeOut(resolveOut(news)),
            snapshotHash: generated.snapshotHash,
            migrations: [...generated.migrations],
          };
        }),
        delete: Effect.fn(function* () {
          // Migrations are checked in and shared with other environments;
          // removing the resource keeps them.
        }),
      };
    }),
  );
