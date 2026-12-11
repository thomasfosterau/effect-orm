/**
 * Migrations for declared SQLite databases.
 *
 * The engine (state table, diffing, ordering, dependents) is
 * `Migration` in `@thomasfosterau/effect-orm`; this module renders SQLite DDL:
 *
 * - tables: `CREATE TABLE`, `ALTER TABLE ... ADD COLUMN` where SQLite
 *   allows it, and otherwise (constraint changes included) a table rebuild (create a copy with the new
 *   definition, copy the rows, drop the old table, rename). A rebuild drops
 *   the table's indexes and triggers and breaks views over it, so the
 *   engine recreates those around it;
 * - views and indexes (core) and triggers (`Trigger.make`);
 * - `SchemaObject.raw` objects.
 *
 * Foreign keys are switched off for the migration (SQLite ignores that
 * pragma inside a transaction) and checked with `PRAGMA foreign_key_check`
 * before committing.
 *
 *     yield* Migrator.apply(app)                 // migrate to the declaration
 *     const plan = yield* Migrator.plan(app)     // or look first: plan.statements
 */
import type * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import * as Effect from "effect/Effect";
import { Dialect, Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import { columnDefinition, createTable, quote } from "./Ddl.ts";
import type { TriggerDefinition } from "./Trigger.ts";

/** Whether SQLite's `ADD COLUMN` can add this column in place. */
const canAddInPlace = (col: Snapshot.ColumnSnapshot) =>
  !col.generated &&
  !col.primaryKey &&
  !col.unique &&
  col.defaultSql === undefined &&
  !col.references &&
  (!col.notNull || col.default !== undefined);

const alterTable = (
  _before: Snapshot.TableSnapshot,
  table: Snapshot.TableSnapshot,
  changes: ReadonlyArray<Snapshot.ColumnChange>,
  constraints: ReadonlyArray<Snapshot.ConstraintChange>,
) => {
  // SQLite cannot add or drop a constraint in place.
  const rebuild =
    constraints.length > 0 ||
    changes.some((c) => c._tag !== "AddColumn" || !canAddInPlace(c.column));
  if (!rebuild) {
    return {
      statements: changes.map((c) =>
        c._tag === "AddColumn"
          ? `ALTER TABLE ${quote(table.name)} ADD COLUMN ${columnDefinition(c.column)}`
          : "",
      ),
      invalidates: () => false,
    };
  }
  const skip = new Set(
    changes.flatMap((c) =>
      c._tag === "AddColumn" || c._tag === "DropColumn" ? [c.column.name] : [],
    ),
  );
  // Columns on both sides are copied; added columns take their default, and
  // generated columns are computed again.
  const copied = table.definition.columns.filter((c) => !skip.has(c.name) && !c.generated);
  const temp = `__new_${table.name}`;
  const cols = copied.map((c) => quote(c.name)).join(", ");
  return {
    statements: [
      createTable(table, temp),
      ...(copied.length > 0
        ? [`INSERT INTO ${quote(temp)} (${cols}) SELECT ${cols} FROM ${quote(table.name)}`]
        : []),
      `DROP TABLE ${quote(table.name)}`,
      `ALTER TABLE ${quote(temp)} RENAME TO ${quote(table.name)}`,
    ],
    // The old table's indexes and triggers go with it, and views over it break.
    invalidates: () => true,
  };
};

const trigger: Migration.KindRenderer = {
  create: (o) => {
    const d = o.definition as TriggerDefinition;
    return [
      `CREATE TRIGGER ${quote(o.name)} ${d.timing} ${d.event} ON ${quote(d.table)} FOR EACH ROW${d.when ? ` WHEN ${d.when}` : ""}\nBEGIN\n  ${d.body.map((s) => `${s.replace(/;\s*$/, "")};`).join("\n  ")}\nEND`,
    ];
  },
  drop: (o) => [`DROP TRIGGER IF EXISTS ${quote(o.name)}`],
};

export const renderer: Migration.Renderer = {
  dialect: Dialect.sqlite,
  table: {
    create: (t) => [createTable(t)],
    drop: (t) => [`DROP TABLE ${quote(t.name)}`],
    alter: alterTable,
  },
  kinds: { trigger },
};

const migrator = Migration.make({
  renderer,
  stateTableDdl: `CREATE TABLE IF NOT EXISTS ${quote(Migration.stateTable)} (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "database" TEXT NOT NULL,
  "snapshot" TEXT NOT NULL,
  "statements" TEXT NOT NULL,
  "applied_at" INTEGER NOT NULL
)`,
  around: (sql, effect) =>
    Effect.gen(function* () {
      const [fk] = yield* sql.unsafe<{ foreign_keys: number }>("PRAGMA foreign_keys")
        .withoutTransform;
      if (!fk?.foreign_keys) return yield* effect;
      yield* sql.unsafe("PRAGMA foreign_keys = OFF");
      return yield* effect.pipe(
        Effect.ensuring(sql.unsafe("PRAGMA foreign_keys = ON").pipe(Effect.ignore)),
      );
    }),
  check: (sql, database) =>
    Effect.gen(function* () {
      const violations = yield* sql.unsafe("PRAGMA foreign_key_check").withoutTransform;
      if (violations.length > 0) {
        return yield* new Migration.ForeignKeyError({ database, violations });
      }
    }),
});

export const { plan, apply, baseline, history } = migrator;
export const stateTable = Migration.stateTable;

/** SQLite for migration files and the `effect-orm` command. */
export const dialect: MigrationFiles.Dialect = { renderer, migrator };
export type Plan = Migration.Plan;
export const {
  BaselineError,
  DestructiveMigrationError,
  ForeignKeyError,
  StateError,
  UnsupportedChangeError,
} = Migration;
