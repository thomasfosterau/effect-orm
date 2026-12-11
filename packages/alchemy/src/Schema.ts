import { type Database, Dialect as Dialects, Snapshot } from "@thomasfosterau/effect-orm";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Generate from "./Generate.ts";
import type { Providers } from "./Providers.ts";

export type Dialect = Generate.Dialect;

export interface SchemaOptions {
  /** The declared database, from `Database.make`. */
  readonly database: Database.AnyDatabase;
  /**
   * SQL dialect to write migrations for: `postgres` for Neon, PlanetScale
   * Postgres, Supabase, Fly Postgres...; `sqlite` for Cloudflare D1, Turso
   * and Durable Objects.
   *
   * @default "postgres"
   */
  readonly dialect?: Dialect | undefined;
  /**
   * Output directory for migrations, relative to the current working
   * directory, in drizzle-kit's v1 layout:
   * `{out}/{timestamp}_{database}/{migration.sql, snapshot.json}`.
   *
   * @default "./migrations"
   */
  readonly out?: string | undefined;
  /**
   * Generate migrations that drop tables or columns. Renames are not
   * detected, so a renamed table or column is a drop plus a create.
   *
   * @default false
   */
  readonly allowDestructive?: boolean | undefined;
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
  readonly baseline?: boolean | "force" | undefined;
}

/** The resource's stored props: the declaration as plain JSON. */
export interface SchemaProps {
  /** Name of the declared database. */
  readonly database: string;
  readonly dialect: Dialect;
  /** `Snapshot.fromDatabase(database, dialect)`. */
  readonly snapshot: Snapshot.Snapshot;
  readonly out?: string | undefined;
  readonly allowDestructive?: boolean | undefined;
  readonly baseline?: boolean | "force" | undefined;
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
 * Drops of tables or columns are refused unless `allowDestructive` is set,
 * and changes the dialect cannot express fail before anything is written.
 * Removing the resource leaves the migrations folder alone: migration files
 * are meant to be checked in.
 */
export const Schema = (id: string, options: SchemaOptions) => {
  if (options.database.steps.length > 0) {
    throw new Generate.VersionStepsError({
      database: options.database.name,
      steps: options.database.steps.length,
    });
  }
  const dialect = options.dialect ?? "postgres";
  return SchemaResource(id, {
    database: options.database.name,
    dialect,
    snapshot: Snapshot.fromDatabase(
      options.database,
      dialect === "postgres" ? Dialects.postgres : Dialects.sqlite,
    ),
    ...(options.out !== undefined ? { out: options.out } : {}),
    ...(options.allowDestructive !== undefined
      ? { allowDestructive: options.allowDestructive }
      : {}),
    ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
  });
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

      const options = (props: SchemaProps): Generate.GenerateOptions => ({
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
          return next.changes.length > 0 || output.out !== relativeOut(resolveOut(news))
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
            if (baselined.written) {
              const c = baselined.comparison!;
              yield* session.note(
                `Wrote baseline ${baselined.written} for ${news.database}, taking over from drizzle-kit` +
                  (c.differences.length > 0 ? ` despite ${c.differences.length} differences` : "") +
                  (c.unchecked.length > 0 ? ` (${c.unchecked.length} things left unchecked)` : ""),
              );
            }
          }
          const generated = yield* provide(Generate.generate(options(news)));
          if (generated.written) {
            yield* session.note(`Wrote migration ${generated.written} for ${news.database}`);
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
