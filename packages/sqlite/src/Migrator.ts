/**
 * Migrations for declared databases.
 *
 * The migrator keeps the schema state in a table, `_effect_orm_schema`: one
 * row per applied migration, holding the database's name, the snapshot of
 * its tables after the migration and the statements that were run. To
 * migrate, it diffs the latest stored snapshot against the declaration and
 * renders the difference as SQLite DDL:
 *
 * - new tables become `CREATE TABLE`, in dependency order;
 * - new columns become `ALTER TABLE ... ADD COLUMN` where SQLite allows it;
 * - anything else (changed or dropped columns, new primary key or unique
 *   columns, expression defaults) rebuilds the table: create a copy with
 *   the new definition, copy the rows across, drop the old table and rename.
 *
 * Every migration runs in one transaction together with the state update,
 * so a failure leaves both the schema and the state untouched. Dropping
 * tables or columns is refused unless `allowDestructive` is set.
 *
 *     yield* Migrator.apply(app)                 // migrate to the declaration
 *     const plan = yield* Migrator.plan(app)     // or look first: plan.statements
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Database, Snapshot } from "@effect-orm/core";
import { columnDefinition, createTable, quote } from "./Ddl.ts";

export const stateTable = "_effect_orm_schema";

export interface Plan {
  readonly database: string;
  readonly from: Snapshot.Snapshot;
  readonly to: Snapshot.Snapshot;
  readonly changes: ReadonlyArray<Snapshot.Change>;
  readonly statements: ReadonlyArray<string>;
  /** True when the plan drops tables or columns. */
  readonly destructive: boolean;
}

export interface ApplyOptions {
  /** Allow plans that drop tables or columns. */
  readonly allowDestructive?: boolean;
}

export class DestructiveMigrationError extends Data.TaggedError("DestructiveMigrationError")<{
  readonly database: string;
  readonly changes: ReadonlyArray<Snapshot.Change>;
}> {
  override get message() {
    return `Migrating "${this.database}" would ${this.changes.map(Snapshot.describe).join(", ")}. Pass { allowDestructive: true } to allow it.`;
  }
}

/** The stored schema state could not be read. */
export class StateError extends Data.TaggedError("StateError")<{
  readonly database: string;
  readonly cause: Schema.SchemaError;
}> {}

/** The migrated data no longer satisfies the foreign keys. Nothing was applied. */
export class ForeignKeyError extends Data.TaggedError("ForeignKeyError")<{
  readonly database: string;
  readonly violations: ReadonlyArray<{ readonly table: string; readonly parent: string }>;
}> {}

export type MigrationError = SqlError | DestructiveMigrationError | StateError | ForeignKeyError;

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Whether SQLite's `ADD COLUMN` can add this column in place. */
const canAddInPlace = (col: Snapshot.ColumnSnapshot) =>
  !col.primaryKey &&
  !col.unique &&
  col.defaultSql === undefined &&
  (!col.notNull || col.default !== undefined);

/** SQLite statements for a diff. */
export const render = (
  to: Snapshot.Snapshot,
  changes: ReadonlyArray<Snapshot.Change>,
): ReadonlyArray<string> => {
  const target = new Map(to.tables.map((t) => [t.name, t]));
  const rebuild = new Set<string>();
  const adds: Array<string> = [];
  for (const change of changes) {
    if (change._tag === "AlterColumn" || change._tag === "DropColumn") rebuild.add(change.table);
    if (change._tag === "AddColumn" && !canAddInPlace(change.column)) rebuild.add(change.table);
  }
  for (const change of changes) {
    if (change._tag === "AddColumn" && !rebuild.has(change.table)) {
      adds.push(`ALTER TABLE ${quote(change.table)} ADD COLUMN ${columnDefinition(change.column)}`);
    }
  }

  const statements: Array<string> = [];
  // Creates come first and in dependency order (`to.tables` is sorted).
  const creates = new Set(changes.flatMap((c) => (c._tag === "CreateTable" ? [c.table.name] : [])));
  for (const table of to.tables) if (creates.has(table.name)) statements.push(createTable(table));
  statements.push(...adds);

  for (const name of rebuild) {
    const table = target.get(name)!;
    const dropped = new Set(
      changes.flatMap((c) => (c._tag === "DropColumn" && c.table === name ? [c.column.name] : [])),
    );
    const added = new Set(
      changes.flatMap((c) => (c._tag === "AddColumn" && c.table === name ? [c.column.name] : [])),
    );
    // Columns that exist on both sides are copied; added columns take their default.
    const copied = table.columns.filter((c) => !added.has(c.name) && !dropped.has(c.name));
    const temp = `__new_${name}`;
    const cols = copied.map((c) => quote(c.name)).join(", ");
    statements.push(createTable(table, temp));
    if (copied.length > 0) {
      statements.push(`INSERT INTO ${quote(temp)} (${cols}) SELECT ${cols} FROM ${quote(name)}`);
    }
    statements.push(`DROP TABLE ${quote(name)}`);
    statements.push(`ALTER TABLE ${quote(temp)} RENAME TO ${quote(name)}`);
  }

  for (const change of changes) {
    if (change._tag === "DropTable") statements.push(`DROP TABLE ${quote(change.table.name)}`);
  }
  return statements;
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const ensureStateTable = (sql: SqlClient.SqlClient) =>
  sql.unsafe(
    `CREATE TABLE IF NOT EXISTS ${quote(stateTable)} (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "database" TEXT NOT NULL,
  "snapshot" TEXT NOT NULL,
  "statements" TEXT NOT NULL,
  "applied_at" INTEGER NOT NULL
)`,
  );

const currentSnapshot = (sql: SqlClient.SqlClient, database: string) =>
  Effect.gen(function* () {
    const rows = yield* sql.unsafe<{ snapshot: string }>(
      `SELECT "snapshot" FROM ${quote(stateTable)} WHERE "database" = ? ORDER BY "id" DESC LIMIT 1`,
      [database],
    ).withoutTransform;
    if (rows.length === 0) return Snapshot.empty;
    return yield* Schema.decodeUnknownEffect(Snapshot.SnapshotFromJson)(rows[0]!.snapshot).pipe(
      Effect.mapError((cause) => new StateError({ database, cause })),
    );
  });

const makePlan = (sql: SqlClient.SqlClient, database: Database.AnyDatabase) =>
  Effect.gen(function* () {
    yield* ensureStateTable(sql);
    const from = yield* currentSnapshot(sql, database.name);
    const to = Snapshot.fromDatabase(database);
    const changes = Snapshot.diff(from, to);
    const plan: Plan = {
      database: database.name,
      from,
      to,
      changes,
      statements: render(to, changes),
      destructive: changes.some(Snapshot.isDestructive),
    };
    return plan;
  });

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/** What `apply` would do, without changing anything (besides creating the state table). */
export const plan = (
  database: Database.AnyDatabase,
): Effect.Effect<Plan, SqlError | StateError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => makePlan(sql, database));

/** Migrate the database to its declaration. Returns the plan that was applied. */
export const apply = (
  database: Database.AnyDatabase,
  options?: ApplyOptions,
): Effect.Effect<Plan, MigrationError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Table rebuilds drop a table that others may reference, so foreign keys
    // are switched off for the migration (SQLite ignores this pragma inside a
    // transaction) and checked as a whole before committing.
    const [fk] = yield* sql.unsafe<{ foreign_keys: number }>("PRAGMA foreign_keys")
      .withoutTransform;
    const restore = fk?.foreign_keys
      ? sql.unsafe("PRAGMA foreign_keys = ON").pipe(Effect.ignore)
      : Effect.void;
    if (fk?.foreign_keys) yield* sql.unsafe("PRAGMA foreign_keys = OFF");
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const p = yield* makePlan(sql, database);
          if (p.changes.length === 0) return p;
          if (p.destructive && !options?.allowDestructive) {
            return yield* new DestructiveMigrationError({
              database: database.name,
              changes: p.changes.filter(Snapshot.isDestructive),
            });
          }
          for (const statement of p.statements) yield* sql.unsafe(statement);
          if (fk?.foreign_keys) {
            const violations = yield* sql.unsafe<{ table: string; parent: string }>(
              "PRAGMA foreign_key_check",
            ).withoutTransform;
            if (violations.length > 0) {
              return yield* new ForeignKeyError({ database: database.name, violations });
            }
          }
          yield* sql.unsafe(
            `INSERT INTO ${quote(stateTable)} ("database", "snapshot", "statements", "applied_at") VALUES (?, ?, ?, ?)`,
            [database.name, JSON.stringify(p.to), JSON.stringify(p.statements), Date.now()],
          );
          return p;
        }),
      )
      .pipe(Effect.ensuring(restore));
  }).pipe(Effect.withSpan("effect-orm.migrate", { attributes: { "db.namespace": database.name } }));

export interface HistoryEntry {
  readonly id: number;
  readonly statements: ReadonlyArray<string>;
  readonly appliedAt: Date;
}

/** Migrations applied to a database, oldest first. */
export const history = (
  database: Database.AnyDatabase,
): Effect.Effect<ReadonlyArray<HistoryEntry>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureStateTable(sql);
    const rows = yield* sql.unsafe<{ id: number; statements: string; applied_at: number }>(
      `SELECT "id", "statements", "applied_at" FROM ${quote(stateTable)} WHERE "database" = ? ORDER BY "id"`,
      [database.name],
    ).withoutTransform;
    return rows.map((r) => ({
      id: r.id,
      statements: JSON.parse(r.statements) as ReadonlyArray<string>,
      appliedAt: new Date(r.applied_at),
    }));
  });
