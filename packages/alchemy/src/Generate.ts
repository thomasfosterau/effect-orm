/**
 * Migration files from declared databases.
 *
 * The migrators in `@thomasfosterau/effect-orm-pg` and `@thomasfosterau/effect-orm-sqlite` migrate a live
 * database, keeping their state in a table. Alchemy's database resources
 * (`Neon.Branch`, `Cloudflare.D1.Database`, `Fly.Postgres`, ...)
 * apply migration *files* instead, tracking them in `__alchemy_migrations`.
 * This module bridges the two: it diffs a declaration against the snapshot
 * stored with the newest migration in a folder, renders the changes with the
 * dialect's migration renderer, and writes them as the next migration, in
 * drizzle-kit's v1 layout that those resources read:
 *
 *     {out}/{YYYYMMDDHHMMSS}_{database}/migration.sql
 *     {out}/{YYYYMMDDHHMMSS}_{database}/snapshot.json
 *
 * Statements are separated by `--> statement-breakpoint` markers.
 */
import * as crypto from "node:crypto";
import { Migration, Snapshot } from "@thomasfosterau/effect-orm";
import * as DrizzleKit from "@thomasfosterau/effect-orm-pg/DrizzleKit";
import { renderer as pgRenderer } from "@thomasfosterau/effect-orm-pg/Migrator";
import { renderer as sqliteRenderer } from "@thomasfosterau/effect-orm-sqlite/Migrator";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type Dialect = "postgres" | "sqlite";

export const renderers: Record<Dialect, Migration.Renderer> = {
  postgres: pgRenderer,
  sqlite: sqliteRenderer,
};

/** Separates statements in `migration.sql`, as drizzle-kit writes it. */
export const statementBreakpoint = "--> statement-breakpoint";

/** Matches migration directories: `YYYYMMDDHHMMSS_name`. */
const migrationDir = /^(\d{14})_.+/;

export interface GenerateOptions {
  /** Name of the declared database, used in the migration directory's name. */
  readonly database: string;
  /** The declaration, as `Snapshot.fromDatabase` renders it for `dialect`. */
  readonly snapshot: Snapshot.Snapshot;
  readonly dialect: Dialect;
  /** Absolute path of the migrations folder. */
  readonly out: string;
  /** Allow migrations that drop tables or columns. */
  readonly allowDestructive?: boolean | undefined;
}

/** A pending migration that would drop tables or columns. Nothing was written. */
export class DestructiveMigrationError extends Data.TaggedError("DestructiveMigrationError")<{
  readonly database: string;
  readonly changes: ReadonlyArray<Snapshot.Change>;
}> {
  override get message() {
    return `The next migration of "${this.database}" would ${this.changes.map(Snapshot.describe).join(", ")}. Set allowDestructive: true to generate it.`;
  }
}

/** A stored `snapshot.json` could not be read. */
export class InvalidSnapshotError extends Data.TaggedError("InvalidSnapshotError")<{
  readonly file: string;
  /** Why it failed to decode; undefined when it is not JSON at all. */
  readonly cause: Schema.SchemaError | undefined;
}> {
  override get message() {
    return `Invalid effect-orm snapshot at ${this.file}: ${this.cause?.message ?? "not JSON"}`;
  }
}

/**
 * The newest snapshot under `out` was written by drizzle-kit. Nothing was
 * written: take the folder over with {@link baseline} first.
 */
export class DrizzleKitFolderError extends Data.TaggedError("DrizzleKitFolderError")<{
  readonly file: string;
}> {
  override get message() {
    return `The newest snapshot, ${this.file}, was written by drizzle-kit. Take the folder over first: set baseline: true on EffectOrm.Schema, or run Generate.baseline.`;
  }
}

/**
 * The declaration does not match the database drizzle-kit's migrations
 * left. Nothing was written.
 */
export class BaselineMismatchError extends Data.TaggedError("BaselineMismatchError")<{
  readonly database: string;
  readonly differences: ReadonlyArray<string>;
}> {
  override get message() {
    return `The declaration of "${this.database}" does not match drizzle-kit's migrations:\n${this.differences.map((d) => `  - ${d}`).join("\n")}\nChange the declaration to match, or pass force: true to baseline anyway.`;
  }
}

export interface Pending {
  readonly changes: ReadonlyArray<Snapshot.Change>;
  readonly statements: ReadonlyArray<string>;
  readonly destructive: boolean;
}

export interface Generated {
  /** Every migration directory under `out`, oldest first. */
  readonly migrations: ReadonlyArray<string>;
  /** The directory written by this call, if there were changes. */
  readonly written: string | undefined;
  /** sha256 of the newest snapshot. Unchanged while the declaration is. */
  readonly snapshotHash: string;
}

export const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

const encodeSnapshot = Schema.encodeSync(Snapshot.SnapshotFromJson);
const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot.SnapshotFromJson);

/** The canonical JSON of a snapshot, as stored in `snapshot.json`. */
export const snapshotJson = (snapshot: Snapshot.Snapshot): string =>
  JSON.stringify(JSON.parse(encodeSnapshot(snapshot)), null, 2);

/**
 * `snapshot.json` as written: the snapshot, plus the snapshot its migration
 * was generated from (its sha256, or `drizzle-kit:<id>` after a baseline),
 * so that `check` can tell when two branches each added a migration.
 */
const fileJson = (snapshot: Snapshot.Snapshot, parent: string | undefined): string => {
  const { version, objects } = JSON.parse(encodeSnapshot(snapshot)) as {
    version: number;
    objects: unknown;
  };
  return JSON.stringify({ version, ...(parent === undefined ? {} : { parent }), objects }, null, 2);
};

/** The `parent` a migration written after `latest` records. */
const parentOf = (
  latest: StoredSnapshot | undefined,
): Effect.Effect<string | undefined, InvalidSnapshotError> =>
  latest === undefined
    ? Effect.succeed(undefined)
    : latest.writer === "drizzle-kit"
      ? Effect.succeed(`drizzle-kit:${String((latest.json as { id: unknown }).id)}`)
      : Effect.map(decodeStored(latest), (snapshot) => sha256(snapshotJson(snapshot)));

/** Migration directories under `out`, oldest first. Empty when `out` does not exist. */
export const listMigrations = Effect.fn("effect-orm.listMigrations")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(out))) return [];
  return (yield* fs.readDirectory(out)).filter((name) => migrationDir.test(name)).sort();
});

/** A migration's `snapshot.json`, parsed, and who wrote it. */
export interface StoredSnapshot {
  readonly dir: string;
  readonly file: string;
  readonly writer: "effect-orm" | "drizzle-kit";
  readonly json: unknown;
}

/** Every migration's `snapshot.json` under `out`, oldest first. Folders without one are skipped. */
export const readSnapshots = Effect.fn("effect-orm.readSnapshots")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stored: Array<StoredSnapshot> = [];
  for (const dir of yield* listMigrations(out)) {
    const file = path.join(out, dir, "snapshot.json");
    if (!(yield* fs.exists(file))) continue;
    const text = yield* fs.readFileString(file);
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => new InvalidSnapshotError({ file, cause: undefined }),
    });
    stored.push({
      dir,
      file,
      writer: DrizzleKit.isSnapshot(json) ? "drizzle-kit" : "effect-orm",
      json,
    });
  }
  return stored as ReadonlyArray<StoredSnapshot>;
});

const decodeStored = (stored: StoredSnapshot) =>
  decodeSnapshot(JSON.stringify(stored.json)).pipe(
    Effect.mapError((cause) => new InvalidSnapshotError({ file: stored.file, cause })),
  );

/**
 * The snapshot stored with the newest migration that has one, or the empty
 * snapshot. Fails with {@link DrizzleKitFolderError} when drizzle-kit wrote it.
 */
export const readLatestSnapshot = Effect.fn("effect-orm.readLatestSnapshot")(function* (
  out: string,
) {
  const latest = (yield* readSnapshots(out)).at(-1);
  if (latest === undefined) {
    return { snapshot: Snapshot.empty, hash: sha256(snapshotJson(Snapshot.empty)) };
  }
  if (latest.writer === "drizzle-kit")
    return yield* new DrizzleKitFolderError({ file: latest.file });
  const snapshot = yield* decodeStored(latest);
  return { snapshot, hash: sha256(snapshotJson(snapshot)) };
});

/** What the next migration would hold, without writing anything. */
export const pending = Effect.fn("effect-orm.pending")(function* (options: GenerateOptions) {
  const { snapshot: from } = yield* readLatestSnapshot(options.out);
  const changes = Snapshot.diff(from, options.snapshot);
  if (changes.length === 0) return { changes, statements: [], destructive: false } as Pending;
  const { statements } = yield* Effect.try({
    try: () => Migration.render(renderers[options.dialect], from, options.snapshot, changes),
    catch: (e) =>
      e instanceof Migration.UnsupportedChangeError
        ? e
        : new Migration.UnsupportedChangeError({ reason: String(e) }),
  });
  return {
    changes,
    statements,
    destructive: changes.some(Snapshot.isDestructive),
  } as Pending;
});

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** `YYYYMMDDHHMMSS` in UTC. */
export const timestamp = (millis: number) => {
  const d = new Date(millis);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
};

const parseTimestamp = (prefix: string) =>
  Date.UTC(
    Number(prefix.slice(0, 4)),
    Number(prefix.slice(4, 6)) - 1,
    Number(prefix.slice(6, 8)),
    Number(prefix.slice(8, 10)),
    Number(prefix.slice(10, 12)),
    Number(prefix.slice(12, 14)),
  );

const slug = (name: string) => name.replace(/[^A-Za-z0-9_-]+/g, "_") || "migration";

/**
 * Write a migration folder named after `name`, timestamped after every
 * existing migration so the folder's history stays linear. Returns its name.
 */
const writeMigration = Effect.fn("effect-orm.writeMigration")(function* (
  out: string,
  name: string,
  sql: string,
  snapshot: Snapshot.Snapshot,
) {
  const parent = yield* parentOf((yield* readSnapshots(out)).at(-1));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const newest = (yield* listMigrations(out)).at(-1)?.match(migrationDir)?.[1];
  const now = yield* Clock.currentTimeMillis;
  const millis = newest === undefined ? now : Math.max(now, parseTimestamp(newest) + 1000);
  const written = `${timestamp(millis)}_${slug(name)}`;
  const dir = path.join(out, written);
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, "migration.sql"), sql);
  yield* fs.writeFileString(path.join(dir, "snapshot.json"), fileJson(snapshot, parent) + "\n");
  return written;
});

/**
 * Write the next migration for the declaration, if it differs from the
 * newest stored snapshot. Its timestamp always sorts after every existing
 * migration, so the folder's history stays linear.
 */
export const generate = Effect.fn("effect-orm.generate")(function* (options: GenerateOptions) {
  const next = yield* pending(options);
  let written: string | undefined;
  if (next.changes.length > 0) {
    if (next.destructive && !options.allowDestructive) {
      return yield* new DestructiveMigrationError({
        database: options.database,
        changes: next.changes.filter(Snapshot.isDestructive),
      });
    }
    written = yield* writeMigration(
      options.out,
      options.database,
      // Postgres and SQLite runners send the file whole, so every statement
      // ends with a semicolon; MySQL-style runners split on the markers.
      next.statements.map((s) => `${s.replace(/;\s*$/, "")};`).join(`\n${statementBreakpoint}\n`) +
        "\n",
      options.snapshot,
    );
  }
  return {
    migrations: yield* listMigrations(options.out),
    written,
    snapshotHash: sha256(snapshotJson(options.snapshot)),
  } as Generated;
});

/** A custom migration needs a folder that effect-orm already manages. */
export class CustomMigrationError extends Data.TaggedError("CustomMigrationError")<{
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

export interface CustomOptions {
  /** Absolute path of the migrations folder. */
  readonly out: string;
  /** What the migration does, for its folder name: `seed-moderation-thresholds`. */
  readonly name: string;
}

/**
 * Write an empty migration to fill in by hand (drizzle-kit's
 * `generate --custom`), for what declarations can't express yet: data
 * migrations, seeds, one-off fixes. Its `snapshot.json` is the newest
 * snapshot unchanged, so `generate` and `check` carry on as if it weren't
 * there, and its timestamp sorts after every migration, so it runs after the
 * schema it builds on. Fill it in before the next deploy: Alchemy applies it,
 * and records it, as soon as it exists.
 *
 * Each use is a sign that a declarative object is missing; an extension,
 * for one, is `Extension.make` in `@thomasfosterau/effect-orm-pg`.
 */
export const custom = Effect.fn("effect-orm.custom")(function* (options: CustomOptions) {
  const latest = (yield* readSnapshots(options.out)).at(-1);
  if (latest === undefined || latest.writer !== "effect-orm") {
    return yield* new CustomMigrationError({
      reason:
        latest === undefined
          ? `${options.out} has no migrations yet: generate the first one before a custom one`
          : `The newest snapshot, ${latest.file}, is drizzle-kit's: baseline the folder before writing a custom migration`,
    });
  }
  return yield* writeMigration(
    options.out,
    options.name,
    `-- Custom migration "${options.name}": write its SQL here. effect-orm generated nothing,\n-- and the snapshot beside it is the one before, unchanged.\n`,
    yield* decodeStored(latest),
  );
});

// ---------------------------------------------------------------------------
// Taking a folder over from drizzle-kit
// ---------------------------------------------------------------------------

export interface BaselineOptions {
  /** Name of the declared database. */
  readonly database: string;
  /** The declaration, as `Snapshot.fromDatabase` renders it for Postgres. */
  readonly snapshot: Snapshot.Snapshot;
  /** Absolute path of the migrations folder drizzle-kit wrote. */
  readonly out: string;
  /** Write the baseline even when the declaration does not match drizzle-kit's state. */
  readonly force?: boolean | undefined;
}

export interface Baselined {
  /** The directory written, or undefined when the folder needed no baseline. */
  readonly written: string | undefined;
  /** How the declaration compared with drizzle-kit's state, when it was compared. */
  readonly comparison: DrizzleKit.Comparison | undefined;
}

/** Whether the newest snapshot under `out` was written by drizzle-kit. */
export const needsBaseline = Effect.fn("effect-orm.needsBaseline")(function* (out: string) {
  return (yield* readSnapshots(out)).at(-1)?.writer === "drizzle-kit";
});

/**
 * Take over a Postgres migrations folder drizzle-kit (1.0) has been writing,
 * when its newest snapshot is drizzle-kit's.
 *
 * Replays drizzle-kit's snapshots into the state of the database after its
 * newest migration, checks the declaration against it
 * (`DrizzleKit.compare`), and writes a migration that runs nothing but
 * stores the declaration's snapshot. From then on, `generate` diffs against
 * the declaration, so the first migration after the cutover is empty. The
 * baseline migration is applied like any other: Alchemy records it in
 * `__alchemy_migrations` with the drizzle-kit migrations before it.
 *
 * Fails with {@link BaselineMismatchError} if the declaration and the
 * database differ, unless `force` is set. What neither side can describe
 * (CHECK constraints, generated columns, other schemas...) is reported in
 * `comparison.unchecked` and stays in the database as it is.
 */
export const baseline = Effect.fn("effect-orm.baseline")(function* (options: BaselineOptions) {
  const stored = yield* readSnapshots(options.out);
  if (stored.at(-1)?.writer !== "drizzle-kit") {
    return { written: undefined, comparison: undefined } as Baselined;
  }
  const state = yield* Effect.try({
    try: () =>
      DrizzleKit.reconstruct(
        stored
          .filter((s) => s.writer === "drizzle-kit")
          .map((s) => ({ folder: s.dir, snapshot: s.json })),
      ),
    catch: (e) =>
      e instanceof DrizzleKit.DrizzleKitError
        ? e
        : new DrizzleKit.DrizzleKitError({ reason: String(e) }),
  });
  const comparison = DrizzleKit.compare(options.snapshot, state);
  if (comparison.differences.length > 0 && !options.force) {
    return yield* new BaselineMismatchError({
      database: options.database,
      differences: comparison.differences,
    });
  }
  const written = yield* writeMigration(
    options.out,
    `${options.database}_baseline`,
    `-- effect-orm baseline: the declaration of "${options.database}" takes over from drizzle-kit\n-- after snapshot ${state.id}. Nothing to run.\n`,
    options.snapshot,
  );
  return { written, comparison } as Baselined;
});

// ---------------------------------------------------------------------------
// Checking a folder in CI
// ---------------------------------------------------------------------------

/** What `check` found wrong with a migrations folder. */
export class MigrationCheckError extends Data.TaggedError("MigrationCheckError")<{
  readonly database: string;
  readonly problems: ReadonlyArray<string>;
}> {
  override get message() {
    return `The migrations of "${this.database}" need attention:\n${this.problems.map((p) => `  - ${p}`).join("\n")}`;
  }
}

/**
 * Check a migrations folder against the declaration, without a database:
 * the CI gate for generated migrations. It fails with
 * {@link MigrationCheckError} when
 *
 * - the declaration has changes no migration holds yet (a schema change
 *   committed without its migration);
 * - a migration was generated from another snapshot than the one before it,
 *   which happens when two branches each add a migration and both merge:
 *   the later one misses the earlier one's changes. Delete it and generate
 *   it again;
 * - drizzle-kit wrote a migration after the folder was baselined, or the
 *   folder still ends in drizzle-kit's snapshots.
 *
 * Migrations written before snapshots recorded their parent are not
 * checked for the second.
 */
export const check = Effect.fn("effect-orm.check")(function* (options: GenerateOptions) {
  const stored = yield* readSnapshots(options.out);
  const problems: Array<string> = [];
  let previous: StoredSnapshot | undefined;
  for (const s of stored) {
    if (s.writer === "drizzle-kit") {
      if (previous?.writer === "effect-orm") {
        problems.push(
          `${s.dir}: drizzle-kit wrote it after the folder was taken over; generate it with effect-orm instead`,
        );
      }
    } else {
      const parent = (s.json as { parent?: unknown }).parent;
      const expected = yield* parentOf(previous);
      if (typeof parent === "string" && parent !== expected) {
        problems.push(
          `${s.dir}: generated from another snapshot than ${previous?.dir ?? "an empty folder"}'s, so it misses changes (two branches each added a migration). Delete it and generate it again`,
        );
      }
    }
    previous = s;
  }
  if (previous?.writer === "drizzle-kit") {
    problems.push(
      `${previous.dir}: the newest snapshot is drizzle-kit's; baseline the folder first`,
    );
  } else {
    const next = yield* pending(options);
    if (next.changes.length > 0) {
      problems.push(
        `the declaration has changes without a migration: ${next.changes.map(Snapshot.describe).join(", ")}. Generate it`,
      );
    }
  }
  if (problems.length > 0) {
    return yield* new MigrationCheckError({ database: options.database, problems });
  }
});
