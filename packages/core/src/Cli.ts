/**
 * The `effect-orm` command: a thin wrapper around `MigrationFiles` and the
 * dialects' migrators, configured by `effect-orm.config.ts`:
 *
 *     import { defineConfig } from "@thomasfosterau/effect-orm/Cli"
 *     import { Migrator } from "@thomasfosterau/effect-orm-pg"
 *     import { app } from "./src/schema.ts"
 *
 *     export default defineConfig({ database: app, dialect: Migrator.dialect, out: "./migrations" })
 */
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as SqlClient from "effect/sql/SqlClient";
import { CliError, Command, Flag } from "effect/cli";
import type * as Database from "./Database.ts";
import * as MigrationFiles from "./MigrationFiles.ts";
import * as Snapshot from "./Snapshot.ts";
import * as VersionCheck from "./VersionCheck.ts";
import { checkout } from "./internal/base-config.ts";
import { definedKeys } from "./internal/defined.ts";
import * as Array from "effect/Array";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface DatabaseConfig {
  /** The declared database, from `Database.make`. */
  readonly database: Database.AnyDatabase;
  /** The dialect package's `Migrator.dialect`. */
  readonly dialect: MigrationFiles.Dialect;
  /**
   * The migrations folder, relative to the config file.
   *
   * @default "./migrations"
   */
  readonly out?: string;
  /** Let `generate` and `apply` make changes that can lose data. */
  readonly allowDestructive?: boolean;
  /**
   * A connection to the live database, for `verify`, `plan` and `apply`: any
   * layer that provides a `SqlClient`, such as `PgClient.layer({ url })`.
   */
  readonly connection?: Layer.Layer<SqlClient.SqlClient, unknown>;
}

const ConfigTypeId = "~effect-orm/Cli/Config" as const;

export interface Config {
  readonly [ConfigTypeId]: typeof ConfigTypeId;
  readonly databases: ReadonlyArray<DatabaseConfig>;
}

const isConfig = (u: unknown): u is Config => Predicate.hasProperty(u, ConfigTypeId);

/** Declare the database the command works on, or several. */
export const defineConfig = (
  config: DatabaseConfig | { readonly databases: ReadonlyArray<DatabaseConfig> },
): Config => ({
  [ConfigTypeId]: ConfigTypeId,
  databases: "databases" in config ? config.databases : [config],
});

/** A database's config, with `out` made absolute and the declaration snapshotted. */
export interface Target extends DatabaseConfig {
  readonly out: string;
  readonly snapshot: Snapshot.Snapshot;
}

const fail = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: message, userMessage: message }));

/**
 * Load a config file and resolve each database. A TypeScript config needs a
 * runtime that loads `.ts`: Node 22.18 and later strip types.
 */
export const loadConfig = Effect.fn("effect-orm.cli.loadConfig")(function* (
  file: string,
  only: Option.Option<string>,
) {
  const path = yield* Path.Path;
  const absolute = path.resolve(file);
  const url = yield* path
    .toFileUrl(absolute)
    .pipe(
      Effect.mapError(
        (cause) => new CliError.UserError({ cause, userMessage: `Not a file path: ${file}` }),
      ),
    );
  const loaded = yield* Effect.tryPromise({
    // SAFETY: a config module's exports are an object, with its config as the default export.
    try: () => import(url.href) as Promise<{ readonly default?: unknown }>,
    catch: (cause) =>
      new CliError.UserError({ cause, userMessage: `Could not load ${file}: ${String(cause)}` }),
  });
  const config = loaded.default;
  if (!isConfig(config)) {
    return yield* fail(`${file} must export defineConfig(...) as its default`);
  }
  const dir = path.dirname(absolute);
  const targets = config.databases
    .filter((d) => Option.isNone(only) || d.database.name === only.value)
    .map((d): Target => ({
      ...d,
      out: path.resolve(dir, d.out ?? "./migrations"),
      snapshot: Snapshot.fromDatabase(d.database, d.dialect.renderer.dialect),
    }));
  if (Array.isReadonlyArrayEmpty(targets)) {
    return yield* fail(
      Option.isSome(only)
        ? `${file} declares no database named "${only.value}"`
        : `${file} declares no databases`,
    );
  }

  return targets;
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Show a failure's message, not its stack: these are the user's to fix. */
const asUserError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (e) =>
    e instanceof CliError.UserError
      ? e
      : new CliError.UserError({
          cause: e,
          userMessage: Predicate.isError(e) ? e.message : String(e),
        }),
  );

const list = (title: string, lines: ReadonlyArray<string>) =>
  Array.isReadonlyArrayEmpty(lines)
    ? Effect.void
    : Console.log([title, ...lines.map((l) => `  - ${l}`)].join("\n"));

const root = Command.make("effect-orm").pipe(
  Command.withSharedFlags({
    config: Flag.String("config").pipe(
      Flag.withAlias("c"),
      Flag.withDescription("The config file"),
      Flag.withDefault("effect-orm.config.ts"),
    ),
    database: Flag.String("database").pipe(
      Flag.withAlias("d"),
      Flag.withDescription("Only this declared database"),
      Flag.optional,
    ),
  }),
  Command.withDescription("Migration files and checks for Effect ORM databases"),
);

/** Each target of the command's config in turn. */
const eachTarget = <E, R>(f: (target: Target) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const { config, database } = yield* root;
    const targets = yield* loadConfig(config, database);
    yield* Effect.forEach(targets, (target) => asUserError(f(target)), {
      concurrency: 1,
      discard: true,
    });
  });

const fileOptions = (t: Target): MigrationFiles.GenerateOptions =>
  definedKeys({
    database: t.database.name,
    dialect: t.dialect,
    snapshot: t.snapshot,
    out: t.out,
    allowDestructive: t.allowDestructive,
  });

const generate = Command.make(
  "generate",
  {
    custom: Flag.String("custom").pipe(
      Flag.withDescription("Write an empty migration with this name, to fill in by hand"),
      Flag.optional,
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("What the migration does, for its folder's name"),
      Flag.optional,
    ),
  },
  ({ custom, name }) =>
    eachTarget((t) =>
      Effect.gen(function* () {
        if (Option.isSome(custom)) {
          if (Option.isSome(name))
            return yield* fail("Pass --custom <name> or --name <name>, not both");
          const written = yield* MigrationFiles.custom({ out: t.out, name: custom.value });
          return yield* Console.log(`${t.database.name}: wrote ${written}, to fill in`);
        }
        yield* MigrationFiles.withoutSteps(t.database);
        const generated = yield* MigrationFiles.generate({
          ...fileOptions(t),
          ...definedKeys({ name: Option.getOrUndefined(name) }),
        });
        yield* Console.log(
          Option.match(generated.written, {
            onNone: () => `${t.database.name}: no changes`,
            onSome: (dir) => `${t.database.name}: wrote ${dir}`,
          }),
        );
      }),
    ),
).pipe(Command.withDescription("Write the next migration for each declared database"));

/** The databases the config of commit `ref` declares, if it has one. */
const baseDatabases = (ref: string, config: string) =>
  Effect.gen(function* () {
    const file = yield* checkout(ref, config);
    if (Option.isNone(file)) return Option.none<ReadonlyArray<Database.AnyDatabase>>();
    const targets = yield* loadConfig(file.value, Option.none()).pipe(
      Effect.mapError(
        (cause) =>
          new CliError.UserError({
            cause,
            userMessage: `Could not load ${config} as ${ref} has it, with the packages installed here. ${cause.message}`,
          }),
      ),
    );

    return Option.some(targets.map((t) => t.database));
  }).pipe(Effect.scoped, asUserError);

const showChange = (c: VersionCheck.VersionChange) =>
  Effect.gen(function* () {
    const title = Option.match(c.version, {
      onNone: () => "Without a version:",
      onSome: (name) => `Version "${name}":`,
    });
    yield* Console.log([title, ...c.statements.map((s) => `${s};`)].join("\n"));
    yield* list("Can lose data, as the version says:", c.accepted);
    yield* list("Can break the app version deployed before it:", c.breaking);
  });

/** Compare each declared database with the one at commit `ref`. */
const checkBase = Effect.fnUntraced(function* (ref: string) {
  const { config, database: only } = yield* root;
  const targets = yield* loadConfig(config, only);
  const found = yield* baseDatabases(ref, config);
  if (Option.isNone(found)) {
    return yield* Console.log(`${ref} has no ${config}, so there is nothing to compare with`);
  }
  const names = HashSet.fromIterable(targets.map((t) => t.database.name));
  yield* list(
    `Declared at ${ref}, but no longer here:`,
    found.value
      .map((d) => d.name)
      .filter((name) => Option.isNone(only) && !HashSet.has(names, name)),
  );
  const checkTarget = Effect.fnUntraced(function* ({ database, dialect }: Target) {
    const base = Array.findFirst(found.value, (d) => d.name === database.name);
    if (Option.isNone(base)) return yield* Console.log(`${database.name}: not declared at ${ref}`);
    const report = yield* VersionCheck.check({
      renderer: dialect.renderer,
      base: base.value,
      database,
    });
    yield* Console.log(
      Array.isReadonlyArrayEmpty(report.changes)
        ? `${database.name}: the same schema as ${ref}`
        : `${database.name}: changes since ${ref}`,
    );
    yield* Effect.forEach(report.changes, showChange, { concurrency: 1, discard: true });
    return yield* Array.isReadonlyArrayNonEmpty(report.problems)
      ? fail(
          `${database.name} isn't safe to merge into ${ref}:\n${report.problems.map((p) => `  - ${p}`).join("\n")}`,
        )
      : Effect.void;
  });
  yield* Effect.forEach(targets, checkTarget, { concurrency: 1, discard: true });
});

const checkFolder = eachTarget((t) =>
  Effect.gen(function* () {
    yield* MigrationFiles.check(fileOptions(t));
    yield* Console.log(`${t.database.name}: migrations match the declaration`);
  }),
);

const check = Command.make(
  "check",
  {
    base: Flag.String("base").pipe(
      Flag.withDescription(
        "Compare with the declaration at this commit, such as origin/trunk, instead of migration files",
      ),
      Flag.optional,
    ),
  },
  ({ base }) => Option.match(base, { onNone: () => checkFolder, onSome: checkBase }),
).pipe(
  Command.withDescription(
    "Fail if the declaration has changes without a migration, or migrations from two branches conflict. With --base, fail if it changes a version the base has, or can lose data no version declares",
  ),
);

const noComparison: MigrationFiles.Comparison = { differences: [], unchecked: [] };

const baseline = Command.make(
  "baseline",
  {
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Write the baseline even if the declaration does not match"),
      Flag.withDefault(false),
    ),
  },
  ({ force }) =>
    eachTarget((t) =>
      Effect.gen(function* () {
        const result = yield* MigrationFiles.baseline({
          database: t.database.name,
          dialect: t.dialect,
          snapshot: t.snapshot,
          out: t.out,
          force,
        });
        if (Option.isNone(result.written)) {
          return yield* Console.log(`${t.database.name}: nothing to take over`);
        }
        yield* Console.log(`${t.database.name}: wrote ${result.written.value}`);
        const comparison = Option.getOrElse(result.comparison, () => noComparison);
        yield* list("Differences, written anyway:", comparison.differences);
        yield* list("Not compared, left as they are:", comparison.unchecked);
      }),
    ),
).pipe(Command.withDescription("Take a migrations folder over from drizzle-kit"));

/** Run `f` against the target's live database. */
const live = <A, E>(
  t: Target,
  what: string,
  f: (dialect: MigrationFiles.Dialect) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  t.connection === undefined
    ? fail(`${t.database.name}: ${what} needs a connection in the config`)
    : Effect.provide(f(t.dialect), t.connection);

const verify = Command.make("verify", {}, () =>
  eachTarget((t) =>
    live(t, "verify", ({ verify: verifyLive }) =>
      verifyLive
        ? Effect.gen(function* () {
            const result = yield* verifyLive(t.snapshot);
            yield* list("Not compared:", result.unchecked);
            if (Array.isReadonlyArrayNonEmpty(result.differences)) {
              return yield* fail(
                `${t.database.name} differs from its declaration:\n${result.differences.map((d) => `  - ${d}`).join("\n")}`,
              );
            }
            yield* Console.log(`${t.database.name}: the database matches the declaration`);
          })
        : fail(`${t.database.name}: its dialect cannot read a live database`),
    ),
  ),
).pipe(Command.withDescription("Compare the live database with the declaration"));

const migrator = (t: Target) =>
  t.dialect.migrator
    ? Effect.succeed(t.dialect.migrator)
    : fail(`${t.database.name}: its dialect has no migrator`);

const plan = Command.make("plan", {}, () =>
  eachTarget((t) =>
    live(t, "plan", () =>
      Effect.gen(function* () {
        const p = yield* (yield* migrator(t)).plan(t.database);
        yield* list(
          "Older than the database, which would go back to its version of:",
          Option.toArray(Option.map(p.revertsTo, (at) => at.toISOString())),
        );
        yield* list("Has run versions the declaration doesn't have:", p.undeclared);
        yield* list(
          "Versions to run:",
          p.steps.flatMap((s) => Option.toArray(s.name)),
        );
        yield* list("Can lose data:", p.losses);
        yield* list("Can lose data, as its version says:", p.accepted);
        yield* Console.log(
          Array.isReadonlyArrayEmpty(p.statements)
            ? `${t.database.name}: up to date`
            : `${t.database.name}:\n${p.statements.map((s) => `${s};`).join("\n")}`,
        );
      }),
    ),
  ),
).pipe(Command.withDescription("Print the SQL apply would run against the live database"));

const apply = Command.make(
  "apply",
  {
    allowDestructive: Flag.Boolean("allow-destructive").pipe(
      Flag.withDescription("Allow changes that can lose data"),
      Flag.withDefault(false),
    ),
    allowRevert: Flag.Boolean("allow-revert").pipe(
      Flag.withDescription("Allow going back to a declaration older than the database"),
      Flag.withDefault(false),
    ),
  },
  ({ allowDestructive, allowRevert }) =>
    eachTarget((t) =>
      live(t, "apply", () =>
        Effect.gen(function* () {
          const p = yield* (yield* migrator(t)).apply(t.database, {
            allowDestructive: allowDestructive || t.allowDestructive === true,
            allowRevert,
          });
          yield* Console.log(
            `${t.database.name}: ${Array.isReadonlyArrayEmpty(p.statements) ? "up to date" : `ran ${p.statements.length} statements`}`,
          );
        }),
      ),
    ),
).pipe(
  Command.withDescription("Migrate the live database to its declaration, without migration files"),
);

/** The `effect-orm` command and its subcommands. */
export const command = root.pipe(
  Command.withSubcommands([generate, check, baseline, verify, plan, apply]),
);

/** Run the command on the given arguments (without the executable and script). */
export const run = Command.runWith(command, { version: "0.0.0" });
