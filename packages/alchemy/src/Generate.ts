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
  readonly cause: Schema.SchemaError;
}> {
  override get message() {
    return `Invalid effect-orm snapshot at ${this.file}: ${this.cause.message}`;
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

/** Migration directories under `out`, oldest first. Empty when `out` does not exist. */
export const listMigrations = Effect.fn("effect-orm.listMigrations")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(out))) return [];
  return (yield* fs.readDirectory(out)).filter((name) => migrationDir.test(name)).sort();
});

/** The snapshot stored with the newest migration that has one, or the empty snapshot. */
export const readLatestSnapshot = Effect.fn("effect-orm.readLatestSnapshot")(function* (
  out: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const dir of (yield* listMigrations(out)).reverse()) {
    const file = path.join(out, dir, "snapshot.json");
    if (!(yield* fs.exists(file))) continue;
    const text = yield* fs.readFileString(file);
    const snapshot = yield* decodeSnapshot(text).pipe(
      Effect.mapError((cause) => new InvalidSnapshotError({ file, cause })),
    );
    return { snapshot, hash: sha256(snapshotJson(snapshot)) };
  }
  return { snapshot: Snapshot.empty, hash: sha256(snapshotJson(Snapshot.empty)) };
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
 * Write the next migration for the declaration, if it differs from the
 * newest stored snapshot. Its timestamp always sorts after every existing
 * migration, so the folder's history stays linear.
 */
export const generate = Effect.fn("effect-orm.generate")(function* (options: GenerateOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const next = yield* pending(options);
  let written: string | undefined;
  if (next.changes.length > 0) {
    if (next.destructive && !options.allowDestructive) {
      return yield* new DestructiveMigrationError({
        database: options.database,
        changes: next.changes.filter(Snapshot.isDestructive),
      });
    }
    const existing = yield* listMigrations(options.out);
    const newest = existing.at(-1)?.match(migrationDir)?.[1];
    const now = yield* Clock.currentTimeMillis;
    const millis = newest === undefined ? now : Math.max(now, parseTimestamp(newest) + 1000);
    written = `${timestamp(millis)}_${slug(options.database)}`;
    const dir = path.join(options.out, written);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(
      path.join(dir, "migration.sql"),
      // Postgres and SQLite runners send the file whole, so every statement
      // ends with a semicolon; MySQL-style runners split on the markers.
      next.statements.map((s) => `${s.replace(/;\s*$/, "")};`).join(`\n${statementBreakpoint}\n`) +
        "\n",
    );
    yield* fs.writeFileString(
      path.join(dir, "snapshot.json"),
      snapshotJson(options.snapshot) + "\n",
    );
  }
  return {
    migrations: yield* listMigrations(options.out),
    written,
    snapshotHash: sha256(snapshotJson(options.snapshot)),
  } as Generated;
});
