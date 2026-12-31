/**
 * Migration files from declared databases: the programmatic API behind the
 * `effect-orm` command and the Alchemy `EffectOrm.Schema` resource.
 *
 * The migrators in the dialect packages migrate a live database, keeping
 * their state in a table. Many deploy tools (Alchemy's database resources,
 * drizzle-kit's `migrate`) apply migration *files* instead. This module
 * diffs a declaration against the snapshot stored with the newest migration
 * in a folder, renders the changes with the dialect's renderer, and writes
 * them as the next migration, in drizzle-kit's v1 layout:
 *
 *     {out}/{YYYYMMDDHHMMSS}_{database}/migration.sql
 *     {out}/{YYYYMMDDHHMMSS}_{database}/snapshot.json
 *
 * Statements are separated by `--> statement-breakpoint` markers. It also
 * takes folders over from drizzle-kit (`baseline`), checks them in CI
 * (`check`) and writes hand-written migrations (`custom`).
 */
import { jsonText, parseJson, prettyJsonText } from "./internal/json.ts";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Database from "./Database.ts";
import * as Migration from "./Migration.ts";
import * as Snapshot from "./Snapshot.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as String from "effect/String";
import * as Order from "effect/Order";

/** How a declaration compares with a database it did not migrate. */
export interface Comparison {
  /** Where the declaration and the database disagree. Each is one line. */
  readonly differences: ReadonlyArray<string>;
  /**
   * What could not be compared because one side cannot describe it. These
   * stay in the database as they are.
   */
  readonly unchecked: ReadonlyArray<string>;
}

/** A `snapshot.json` drizzle-kit wrote, with the folder it is in. */
export interface SnapshotFile {
  readonly folder: string;
  readonly snapshot: unknown;
  /**
   * The folder's `migration.sql`, when it has one: what a custom migration
   * (`drizzle-kit generate --custom`) ran, which its snapshot does not record.
   */
  readonly sql?: string;
}

/** drizzle-kit's migration history could not be read. */
export class DrizzleKitError extends Data.TaggedError("DrizzleKitError")<{
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

/**
 * What a dialect package brings to migration files and the `effect-orm`
 * command: `Migrator.dialect` in `@thomasfosterau/effect-orm-pg` and
 * `-sqlite`.
 */
export interface Dialect {
  /** Renders migration SQL. */
  readonly renderer: Migration.Renderer;
  /** The state-table migrator, for `plan` and `apply`. */
  readonly migrator?: Migration.Migrator;
  /**
   * Replays drizzle-kit's snapshots and compares a declaration with the state
   * they leave, for `baseline`. Throws {@link DrizzleKitError}.
   */
  readonly drizzleKit?: (
    files: ReadonlyArray<SnapshotFile>,
    declared: Snapshot.Snapshot,
  ) => { readonly id: string; readonly comparison: Comparison };
  /** Compares the live database with a declaration, for `verify`. */
  readonly verify?: (
    declared: Snapshot.Snapshot,
  ) => Effect.Effect<Comparison, SqlError, SqlClient.SqlClient>;
}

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
  /** Allow migrations that can lose data, such as dropping a table or narrowing a column's type. */
  readonly allowDestructive?: boolean;
  /**
   * What the migration does, added to its folder's name:
   * `add search index` writes `{timestamp}_{database}_add_search_index`.
   */
  readonly name?: string;
}

/** A pending migration that can lose data. Nothing was written. */
export class DestructiveMigrationError extends Data.TaggedError("DestructiveMigrationError")<{
  readonly database: string;
  /** What it can lose, as in `Migration.Plan.losses`. */
  readonly losses: ReadonlyArray<string>;
}> {
  override get message() {
    return `The next migration of "${this.database}" would ${this.losses.join("; ")}. Set allowDestructive: true to generate it.`;
  }
}

/** A stored `snapshot.json` could not be read. */
export class InvalidSnapshotError extends Data.TaggedError("InvalidSnapshotError")<{
  readonly file: string;
  /** Why it failed to decode; none when it is not JSON at all. */
  readonly cause: Option.Option<Schema.SchemaError>;
}> {
  override get message() {
    const why = Option.match(this.cause, {
      onNone: () => "not JSON",
      onSome: (error) => error.message,
    });
    return `Invalid effect-orm snapshot at ${this.file}: ${why}`;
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
    return `The newest snapshot, ${this.file}, was written by drizzle-kit. Take the folder over first: run effect-orm baseline, or set baseline: true on EffectOrm.Schema.`;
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
    return `The declaration of "${this.database}" does not match drizzle-kit's migrations:\n${this.differences.map((difference) => `  - ${difference}`).join("\n")}\nChange the declaration to match, or pass force: true to baseline anyway.`;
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
  readonly written: Option.Option<string>;
  /** sha256 of the newest snapshot. Unchanged while the declaration is. */
  readonly snapshotHash: string;
}

/** Web Crypto rejected a digest. */
class DigestError extends Schema.TaggedError<DigestError>("effect-orm/DigestError")("DigestError", {
  cause: Schema.Defect(),
}) {}

/** The hex sha256 of `text`, by Web Crypto, so this module loads on Workers as well as Node. */
export const sha256 = (text: string): Effect.Effect<string> =>
  Effect.map(
    Effect.tryPromise({
      try: () => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      // SHA-256 over bytes can't fail: a rejection is a broken runtime.
      catch: (cause) => new DigestError({ cause }),
    }).pipe(Effect.orDie),
    (digest) => Hex.encode(new Uint8Array(digest)),
  );

const encodeSnapshot = Schema.encodeSync(Snapshot.SnapshotFromJson);
const JsonText = Schema.fromJsonString(Schema.Unknown);
const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot.SnapshotFromJson);

/** The canonical JSON of a snapshot, as stored in `snapshot.json`. */
export const snapshotJson = (snapshot: Snapshot.Snapshot): string =>
  prettyJsonText(parseJson(encodeSnapshot(snapshot)));

/**
 * `snapshot.json` as written: the snapshot, plus the snapshot its migration
 * was generated from (its sha256, or `drizzle-kit:<id>` after a baseline),
 * so that `check` can tell when two branches each added a migration.
 */
const fileJson = (snapshot: Snapshot.Snapshot, parent: Option.Option<string>): string => {
  // SAFETY: the encoded snapshot is JSON of a `Snapshot`, so it has these two fields.
  const { version, objects } = parseJson(encodeSnapshot(snapshot)) as {
    version: number;
    objects: unknown;
  };
  return prettyJsonText({
    version,
    ...Option.match(parent, { onNone: () => ({}), onSome: (path) => ({ parent: path }) }),
    objects,
  });
};

/** The `parent` a migration written after `latest` records. */
const parentOf = (
  latest: Option.Option<StoredSnapshot>,
): Effect.Effect<Option.Option<string>, InvalidSnapshotError> =>
  Option.match(latest, {
    onNone: () => Effect.succeedNone,
    onSome: (stored) => Effect.asSome(parentHash(stored)),
  });

const parentHash = (stored: StoredSnapshot): Effect.Effect<string, InvalidSnapshotError> =>
  // SAFETY: a drizzle-kit snapshot is an object with an `id`.
  stored.writer === "drizzle-kit"
    ? Effect.succeed(`drizzle-kit:${globalThis.String((stored.json as { id: unknown }).id)}`)
    : Effect.flatMap(decodeStored(stored), (snapshot) => sha256(snapshotJson(snapshot)));

/** Migration directories under `out`, oldest first. Empty when `out` does not exist. */
export const listMigrations = Effect.fn("effect-orm.listMigrations")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(out))) return [];

  return Array.sort(
    (yield* fs.readDirectory(out)).filter((name) => migrationDir.test(name)),
    Order.String,
  );
});

/** A migration's `snapshot.json`, parsed, and who wrote it. */
export interface StoredSnapshot {
  readonly dir: string;
  readonly file: string;
  readonly writer: "effect-orm" | "drizzle-kit";
  readonly json: unknown;
}

/** drizzle-kit's snapshots carry an `id` and a `dialect`; ours have neither. */
const isDrizzleKitSnapshot = (
  input: unknown,
): input is { readonly id: string; readonly dialect: string } =>
  Predicate.isObjectOrArray(input) &&
  // SAFETY: `u` is an object; reading an absent property is `undefined`, and the predicate checks
  // the type.
  Predicate.isString((input as { id?: unknown }).id) &&
  // SAFETY: `u` is an object; reading an absent property is `undefined`, and the predicate checks
  // the type.
  Predicate.isString((input as { dialect?: unknown }).dialect);

/** A file of one migration folder, with its path, if the folder has it. */
const readMigrationFile = Effect.fnUntraced(function* (out: string, dir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const file = path.join(out, dir, name);
  return (yield* fs.exists(file))
    ? Option.some({ file, text: yield* fs.readFileString(file) })
    : Option.none();
});

/** Every migration's `snapshot.json` under `out`, oldest first. Folders without one are skipped. */
export const readSnapshots = Effect.fn("effect-orm.readSnapshots")(function* (out: string) {
  const read = Effect.fnUntraced(function* (dir: string) {
    const found = yield* readMigrationFile(out, dir, "snapshot.json");
    if (Option.isNone(found)) return Option.none<StoredSnapshot>();
    const { file, text } = found.value;
    const json = yield* Schema.decodeEffect(JsonText)(text).pipe(
      Effect.mapError(() => new InvalidSnapshotError({ file, cause: Option.none() })),
    );

    return Option.some<StoredSnapshot>({
      dir,
      file,
      writer: isDrizzleKitSnapshot(json) ? "drizzle-kit" : "effect-orm",
      json,
    });
  });
  const stored = yield* Effect.forEach(yield* listMigrations(out), read, { concurrency: 1 });

  return Array.getSomes(stored);
});

const decodeStored = (stored: StoredSnapshot) =>
  decodeSnapshot(jsonText(stored.json)).pipe(
    Effect.mapError(
      (cause) => new InvalidSnapshotError({ file: stored.file, cause: Option.some(cause) }),
    ),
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
    return { snapshot: Snapshot.empty, hash: yield* sha256(snapshotJson(Snapshot.empty)) };
  }
  if (latest.writer === "drizzle-kit")
    return yield* new DrizzleKitFolderError({ file: latest.file });
  const snapshot = yield* decodeStored(latest);

  return { snapshot, hash: yield* sha256(snapshotJson(snapshot)) };
});

/** What the next migration would hold, without writing anything. */
export const pending = Effect.fn("effect-orm.pending")(function* (options: GenerateOptions) {
  const { snapshot: from } = yield* readLatestSnapshot(options.out);
  const changes = Snapshot.diff(from, options.snapshot);
  if (Array.isReadonlyArrayEmpty(changes))
    return { changes, statements: [], losses: [], destructive: false };
  const { statements, losses } = yield* Effect.try({
    try: () => Migration.render(options.dialect.renderer, from, options.snapshot, changes),
    catch: (entry) =>
      entry instanceof Migration.UnsupportedChangeError
        ? entry
        : new Migration.UnsupportedChangeError({ reason: globalThis.String(entry) }),
  });

  return {
    changes,
    statements,
    losses,
    destructive: Array.isReadonlyArrayNonEmpty(losses),
  };
});

const pad = (count: number, width = 2) => globalThis.String(count).padStart(width, "0");

/** `YYYYMMDDHHMMSS` in UTC. */
export const timestamp = (millis: number) => {
  const dateUtc = DateTime.toDateUtc(DateTime.makeUnsafe(millis));
  return `${dateUtc.getUTCFullYear()}${pad(dateUtc.getUTCMonth() + 1)}${pad(dateUtc.getUTCDate())}${pad(dateUtc.getUTCHours())}${pad(dateUtc.getUTCMinutes())}${pad(dateUtc.getUTCSeconds())}`;
};

const parseTimestamp = (prefix: string) =>
  DateTime.toEpochMillis(
    DateTime.makeUnsafe({
      year: Number(prefix.slice(0, 4)),
      month: Number(prefix.slice(4, 6)),
      day: Number(prefix.slice(6, 8)),
      hour: Number(prefix.slice(8, 10)),
      minute: Number(prefix.slice(10, 12)),
      second: Number(prefix.slice(12, 14)),
    }),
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
  const parent = yield* parentOf(Array.last(yield* readSnapshots(out)));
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
  let written = Option.none<string>();
  if (Array.isReadonlyArrayNonEmpty(next.changes)) {
    if (next.destructive && !options.allowDestructive) {
      return yield* new DestructiveMigrationError({
        database: options.database,
        losses: next.losses.map((loss) => loss.description),
      });
    }
    written = yield* Effect.asSome(
      writeMigration(
        options.out,
        options.name === undefined ? options.database : `${options.database}_${options.name}`,
        // Postgres and SQLite runners send the file whole, so every statement
        // ends with a semicolon; MySQL-style runners split on the markers.
        next.statements
          .map((statement) => `${statement.replace(/;\s*$/, "")};`)
          .join(`\n${statementBreakpoint}\n`) + "\n",
        options.snapshot,
      ),
    );
  }

  return {
    migrations: yield* listMigrations(options.out),
    written,
    snapshotHash: yield* sha256(snapshotJson(options.snapshot)),
  };
});

/** Version steps run only through a migrator: a migration folder holds SQL. */
export class VersionStepsError extends Data.TaggedError("VersionStepsError")<{
  readonly database: string;
  readonly steps: number;
}> {
  override get message() {
    return `"${this.database}" declares ${this.steps} version step${this.steps === 1 ? "" : "s"} (Database.add), which a migration folder cannot run: migrate it with apply, or write the data changes as a custom migration and declare only the latest version.`;
  }
}

/** Fail with `VersionStepsError` when the database has version steps. */
export const withoutSteps = (database: Database.AnyDatabase) =>
  Array.isReadonlyArrayEmpty(database.steps)
    ? Effect.void
    : Effect.fail(new VersionStepsError({ database: database.name, steps: database.steps.length }));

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
  /** Must read drizzle-kit snapshots: Postgres's does. */
  readonly dialect: Dialect;
  /** The declaration, as `Snapshot.fromDatabase` renders it for Postgres. */
  readonly snapshot: Snapshot.Snapshot;
  /** Absolute path of the migrations folder drizzle-kit wrote. */
  readonly out: string;
  /** Write the baseline even when the declaration does not match drizzle-kit's state. */
  readonly force?: boolean;
}

export interface Baselined {
  /** The directory written, or none when the folder needed no baseline. */
  readonly written: Option.Option<string>;
  /** How the declaration compared with drizzle-kit's state, when it was compared. */
  readonly comparison: Option.Option<Comparison>;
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
 * (the dialect's `drizzleKit`), and writes a migration that runs nothing but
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
    return { written: Option.none<string>(), comparison: Option.none<Comparison>() };
  }
  const read = options.dialect.drizzleKit;
  if (!read) {
    return yield* new DrizzleKitError({
      reason: `The ${options.dialect.renderer.dialect.name} dialect cannot read drizzle-kit snapshots`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* Effect.forEach(
    stored.filter((storedSnapshot) => storedSnapshot.writer === "drizzle-kit"),
    Effect.fnUntraced(function* (storedSnapshot) {
      const migration = path.join(options.out, storedSnapshot.dir, "migration.sql");
      const file: SnapshotFile = (yield* fs.exists(migration))
        ? {
            folder: storedSnapshot.dir,
            snapshot: storedSnapshot.json,
            sql: yield* fs.readFileString(migration),
          }
        : { folder: storedSnapshot.dir, snapshot: storedSnapshot.json };

      return file;
    }),
    { concurrency: 1 },
  );
  const { id, comparison } = yield* Effect.try({
    try: () => read(files, options.snapshot),
    catch: (entry) =>
      entry instanceof DrizzleKitError
        ? entry
        : new DrizzleKitError({ reason: globalThis.String(entry) }),
  });
  if (Array.isReadonlyArrayNonEmpty(comparison.differences) && !options.force) {
    return yield* new BaselineMismatchError({
      database: options.database,
      differences: comparison.differences,
    });
  }
  const written = yield* writeMigration(
    options.out,
    `${options.database}_baseline`,
    `-- effect-orm baseline: the declaration of "${options.database}" takes over from drizzle-kit\n-- after snapshot ${id}. Nothing to run.\n`,
    options.snapshot,
  );

  return { written: Option.some(written), comparison: Option.some(comparison) };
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
    return `The migrations of "${this.database}" need attention:\n${this.problems.map((problem) => `  - ${problem}`).join("\n")}`;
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
  // Each migration against the one before it.
  const problemOf = Effect.fnUntraced(function* (storedSnapshot: StoredSnapshot, index: number) {
    const previous = index === 0 ? Option.none<StoredSnapshot>() : Array.get(stored, index - 1);
    if (storedSnapshot.writer === "drizzle-kit") {
      return Option.exists(previous, (part) => part.writer === "effect-orm")
        ? Option.some(
            `${storedSnapshot.dir}: drizzle-kit wrote it after the folder was taken over; generate it with effect-orm instead`,
          )
        : Option.none();
    }
    // SAFETY: an effect-orm snapshot file is an object; reading an absent `parent` is `undefined`.
    const parent = (storedSnapshot.json as { parent?: unknown }).parent;
    const expected = yield* parentOf(previous);

    return Predicate.isString(parent) && !Option.contains(expected, parent)
      ? Option.some(
          `${storedSnapshot.dir}: generated from another snapshot than ${Option.match(previous, { onNone: () => "an empty folder", onSome: (part) => part.dir })}'s, so it misses changes (two branches each added a migration). Delete it and generate it again`,
        )
      : Option.none();
  });
  const problems = Array.getSomes(yield* Effect.forEach(stored, problemOf, { concurrency: 1 }));
  const previous = Array.last(stored).pipe(Option.getOrUndefined);
  if (previous?.writer === "drizzle-kit") {
    problems.push(
      `${previous.dir}: the newest snapshot is drizzle-kit's; baseline the folder first`,
    );
  } else {
    const next = yield* pending(options);
    if (Array.isReadonlyArrayNonEmpty(next.changes)) {
      problems.push(
        `the declaration has changes without a migration: ${next.changes.map(Snapshot.describe).join(", ")}. Generate it`,
      );
    }
  }
  if (Array.isReadonlyArrayNonEmpty(problems)) {
    return yield* new MigrationCheckError({ database: options.database, problems });
  }
});

/** A migration in a folder failed to apply. The failed migration was rolled back. */
export class ApplyFolderError extends Data.TaggedError("ApplyFolderError")<{
  readonly migration: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `Migration ${this.migration} failed: ${Predicate.isError(this.cause) ? this.cause.message : globalThis.String(this.cause)}`;
  }
}

/**
 * The migrations a ledger records are not the ones in the folder. Nothing
 * was run: applying the rest would build a database no fresh one matches.
 */
export class LedgerMismatchError extends Data.TaggedError("LedgerMismatchError")<{
  readonly problems: ReadonlyArray<string>;
}> {
  override get message() {
    return `${ledgerTable} does not match the migrations folder:\n${this.problems.map((problem) => `  - ${problem}`).join("\n")}\nAdd a migration instead of changing an applied one, or rebuild the database.`;
  }
}

/** The table Alchemy records applied migrations in, which `applyFolder`'s `ledger` shares. */
export const ledgerTable = "__alchemy_migrations";

/** The statements of each migration under `out`, oldest first. */
export const readFolder = Effect.fn("effect-orm.readFolder")(function* (out: string) {
  const read = Effect.fnUntraced(function* (dir: string) {
    const found = yield* readMigrationFile(out, dir, "migration.sql");

    if (Option.isNone(found)) return Option.none();
    const statements = found.value.text
      .split(statementBreakpoint)
      .map((statement) => statement.trim())
      .filter((statement) => String.isNonEmpty(statement));
    return Option.some({ dir, statements, text: found.value.text });
  });
  return Array.getSomes(
    yield* Effect.forEach(yield* listMigrations(out), read, { concurrency: 1 }),
  );
});

export interface ApplyFolderOptions {
  /**
   * Record each migration in {@link ledgerTable} and skip the recorded ones,
   * so the folder can be applied to the same database again as it grows. The
   * table is the one Alchemy's database resources keep, so either can carry
   * on from the other. Off by default.
   */
  readonly ledger?: boolean;
}

/** Alchemy's own definition of its table, so that it takes over one made here. */
const createLedger = {
  postgres: `CREATE TABLE IF NOT EXISTS "${ledgerTable}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())`,
  sqlite: `CREATE TABLE IF NOT EXISTS "${ledgerTable}" (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)`,
};

const LedgerRow = Schema.Struct({ name: Schema.String, hash: Schema.String });

/** Creates the ledger if needed. Returns the hash of each migration it records, by folder name. */
const readLedger = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql.unsafe(
    sql.onDialectOrElse({ sqlite: () => createLedger.sqlite, orElse: () => createLedger.postgres }),
  );
  const rows = yield* sql.unsafe(`SELECT name, hash FROM "${ledgerTable}" WHERE name IS NOT NULL`)
    .withoutTransform;
  const recorded = yield* Schema.decodeUnknownEffect(Schema.Array(LedgerRow))(rows).pipe(
    Effect.orDie,
  );

  // Alchemy once recorded a folder as `{dir}/migration.sql`.
  return HashMap.fromIterable(
    recorded.map((result) => [result.name.replace(/\/migration\.sql$/, ""), result.hash] as const),
  );
});

/**
 * Run the migrations under `out`, oldest first, each in its own transaction.
 * Returns how many ran.
 *
 * It records nothing by default, so it is for empty databases made for the
 * run, such as a test database; deploys apply the folder with their own tool
 * (Alchemy, drizzle-kit's `migrate`). With `ledger: true` it records each
 * migration and skips the ones already recorded, for a database that is kept,
 * such as a local one. It then fails with {@link LedgerMismatchError}, before
 * running anything, when a recorded migration was edited or removed, or a new
 * one sorts before a recorded one. Don't run two at once on one database.
 */
export const applyFolder = Effect.fn("effect-orm.applyFolder")(function* (
  out: string,
  options: ApplyFolderOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const migrations = yield* Effect.forEach(
    yield* readFolder(out),
    (match) => Effect.map(sha256(match.text), (hash) => ({ ...match, hash })),
    { concurrency: 1 },
  );
  const applied = options.ledger ? yield* readLedger(sql) : HashMap.empty<string, string>();
  const isApplied = (match: { readonly dir: string }) => HashMap.has(applied, match.dir);
  const remaining = migrations.filter((migration) => !isApplied(migration));
  const newest = Array.findLast(migrations, isApplied);
  const problems = [
    ...[...HashMap.keys(applied)]
      .filter((name) => !migrations.some((migration) => migration.dir === name))
      .map((name) => `${name} was applied, but is not in the folder`),
    ...migrations
      .filter((migration) =>
        Option.exists(HashMap.get(applied, migration.dir), (hash) => hash !== migration.hash),
      )
      .map((migration) => `${migration.dir} was changed after it was applied`),
    ...remaining
      .filter((match) => Option.exists(newest, (node) => match.dir < node.dir))
      .map((match) => `${match.dir} is new, but sorts before an applied migration`),
  ];
  if (Array.isReadonlyArrayNonEmpty(problems)) return yield* new LedgerMismatchError({ problems });
  const record = (match: (typeof migrations)[number]) =>
    sql`INSERT INTO ${sql.literal(`"${ledgerTable}"`)} (hash, created_at, name, applied_at) VALUES (${match.hash}, ${parseTimestamp(match.dir)}, ${match.dir}, CURRENT_TIMESTAMP)`;
  yield* Effect.forEach(
    remaining,
    (migration) =>
      sql
        .withTransaction(
          Effect.forEach(migration.statements, (statement) => sql.unsafe(statement), {
            concurrency: 1,
            discard: true,
          }).pipe(Effect.andThen(options.ledger ? record(migration) : Effect.void)),
        )
        .pipe(
          Effect.mapError((cause) => new ApplyFolderError({ migration: migration.dir, cause })),
        ),
    { concurrency: 1, discard: true },
  );

  return remaining.length;
});
