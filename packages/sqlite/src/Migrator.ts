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
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import type * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SqlError } from "effect/sql/SqlError";
import { type Database, Dialect, Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import { columnDefinition, createTable, isStrict, keepsValues, quote } from "./Ddl.ts";
import * as Extension from "./Extension.ts";
import type { TriggerDefinition } from "./Trigger.ts";
import type { VirtualTableDefinition } from "./VirtualTable.ts";
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";

/**
 * `SqliteClient` of `@effect/sql-sqlite-node`, found by its key rather than
 * imported, so this module loads where `node:sqlite` doesn't (Workers, D1).
 */
const NodeSqliteClient = Context.Service<Extension.Loader>("@effect/sql-sqlite-node/SqliteClient");

/** Whether SQLite's `ADD COLUMN` can add this column in place. */
const canAddInPlace = (col: Snapshot.ColumnSnapshot) =>
  !col.generated &&
  !col.primaryKey &&
  !col.unique &&
  col.defaultSql === undefined &&
  !col.references &&
  (!col.notNull || col.default !== undefined);

/** A column snapshot without its comment, which SQLite does not keep. */
const uncommented = (column: Snapshot.ColumnSnapshot) => ({ ...column, comment: undefined });

const alterTable = (
  before: Snapshot.TableSnapshot,
  table: Snapshot.TableSnapshot,
  columnChanges: ReadonlyArray<Snapshot.ColumnChange>,
  constraints: ReadonlyArray<Snapshot.ConstraintChange>,
) => {
  const changes = columnChanges.filter(
    (columnChange) =>
      !Predicate.isTagged(columnChange, "AlterColumn") ||
      !Equal.equals(uncommented(columnChange.before), uncommented(columnChange.after)),
  );
  // SQLite cannot add or drop a constraint in place.
  const rebuild =
    Array.isReadonlyArrayNonEmpty(constraints) ||
    jsonText(before.definition.options ?? {}) !== jsonText(table.definition.options ?? {}) ||
    changes.some(
      (change) => !Predicate.isTagged(change, "AddColumn") || !canAddInPlace(change.column),
    );
  if (!rebuild) {
    return {
      statements: changes.map((change) =>
        Predicate.isTagged(change, "AddColumn")
          ? `ALTER TABLE ${quote(table.name)} ADD COLUMN ${columnDefinition(change.column, isStrict(table))}`
          : "",
      ),
      invalidates: () => false,
    };
  }
  const skip = HashSet.fromIterable(
    changes.flatMap((change) =>
      Predicate.isTagged(change, "AddColumn") || Predicate.isTagged(change, "DropColumn")
        ? [change.column.name]
        : [],
    ),
  );
  // Columns on both sides are copied; added columns take their default, and
  // generated columns are computed again.
  const copied = table.definition.columns.filter(
    (column) => !HashSet.has(skip, column.name) && !column.generated,
  );
  const temp = `__new_${table.name}`;
  const cols = copied.map((columnSnapshot) => quote(columnSnapshot.name)).join(", ");
  return {
    statements: [
      createTable(table, temp),
      ...(Array.isReadonlyArrayNonEmpty(copied)
        ? [`INSERT INTO ${quote(temp)} (${cols}) SELECT ${cols} FROM ${quote(table.name)}`]
        : []),
      `DROP TABLE ${quote(table.name)}`,
      `ALTER TABLE ${quote(temp)} RENAME TO ${quote(table.name)}`,
    ],
    // The old table's indexes and triggers go with it, and views over it break.
    invalidates: () => true,
  };
};

const trigger = Migration.kind<TriggerDefinition>({
  create: (options) => {
    const definition = options.definition;
    return [
      `CREATE TRIGGER ${quote(options.name)} ${definition.timing} ${definition.event} ON ${quote(definition.table)} FOR EACH ROW${definition.when ? ` WHEN ${definition.when}` : ""}\nBEGIN\n  ${definition.body.map((text) => `${text.replace(/;\s*$/, "")};`).join("\n  ")}\nEND`,
    ];
  },
  drop: (options) => [`DROP TRIGGER IF EXISTS ${quote(options.name)}`],
});

// Extensions are loaded per connection, not created: nothing to render.
const extension: Migration.KindRenderer = {
  create: () => [],
  drop: () => [],
  // Recreating it would recreate its virtual tables, without their rows.
  replace: () => Option.some([]),
};

const createVirtual = (objectSnapshot: Snapshot.ObjectSnapshot): globalThis.Array<string> => {
  // SAFETY: a virtual table's definition is a `VirtualTableDefinition`.
  const definition = objectSnapshot.definition as VirtualTableDefinition;
  return [
    `CREATE VIRTUAL TABLE ${quote(objectSnapshot.name)} USING ${definition.module}(${definition.args.join(", ")})`,
    ...definition.after,
  ];
};

const dropVirtual = (objectSnapshot: Snapshot.ObjectSnapshot): globalThis.Array<string> => [
  // SAFETY: a virtual table's definition is a `VirtualTableDefinition`.
  ...(objectSnapshot.definition as VirtualTableDefinition).drop,
  `DROP TABLE IF EXISTS ${quote(objectSnapshot.name)}`,
];

const virtualTable = Migration.kind<VirtualTableDefinition>({
  create: createVirtual,
  drop: dropVirtual,
  // An index of another table is filled again from it.
  holdsData: (options) => options.definition.copy !== "rebuild",
  losses: (before, after) =>
    after.definition.copy === "rebuild"
      ? []
      : before.definition.columns
          .filter((column) => !after.definition.columns.includes(column))
          .map((column) => `drop column ${after.name}.${column}`),
  // A changed virtual table is recreated, keeping its rows.
  replace: (before, after) => {
    const firstDefinition = before.definition;
    const secondDefinition = after.definition;
    const name = quote(after.name);
    if (secondDefinition.copy === "none") return Option.none();
    if (secondDefinition.copy === "rebuild") {
      // Its `after` statements index the other table's rows again.
      return Option.some([...dropVirtual(before), ...createVirtual(after)]);
    }
    const shared = secondDefinition.columns
      .filter((column) => firstDefinition.columns.includes(column))
      .map(quote);
    const rowid = secondDefinition.rowid && firstDefinition.rowid;
    const copy = quote(`__copy_${after.name}`);
    const from = [...(rowid ? [`rowid AS "__rowid"`] : []), ...shared].join(", ");
    const into = [...(rowid ? ["rowid"] : []), ...shared].join(", ");
    const back = [...(rowid ? [`"__rowid"`] : []), ...shared].join(", ");
    if (into === "") return Option.none();
    return Option.some([
      `CREATE TABLE ${copy} AS SELECT ${from} FROM ${quote(before.name)}`,
      ...dropVirtual(before),
      ...createVirtual(after),
      `INSERT INTO ${name} (${into}) SELECT ${back} FROM ${copy}`,
      `DROP TABLE ${copy}`,
    ]);
  },
});

export const renderer: Migration.Renderer = {
  dialect: Dialect.sqlite,
  table: {
    create: (tableSnapshot) => [createTable(tableSnapshot)],
    drop: (tableSnapshot) => [`DROP TABLE ${quote(tableSnapshot.name)}`],
    alter: alterTable,
    keepsValues,
  },
  kinds: { trigger, extension, virtual_table: virtualTable },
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
      if (Array.isReadonlyArrayNonEmpty(violations)) {
        return yield* new Migration.ForeignKeyError({ database, violations });
      }
    }),
});

/**
 * Load the database's loadable extensions first, when the client can load
 * them (`SqliteClient` of `@effect/sql-sqlite-node`), so its virtual tables
 * can be created.
 */
const withExtensions = <A, E, R>(
  database: Database.AnyDatabase,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  Effect.flatMap(Effect.serviceOption(NodeSqliteClient), (client) =>
    Option.isSome(client)
      ? Effect.andThen(Extension.loadInto(client.value, database), effect)
      : effect,
  );

export const { plan, baseline, history } = migrator;

/** Migrate to the declaration, after loading its loadable extensions. */
export const apply: typeof migrator.apply = (database, options) =>
  // SAFETY: loading the extensions first adds no error or requirement of its own beyond
  // `migrator.apply`'s.
  withExtensions(database, migrator.apply(database, options)) as never;
export const stateTable = Migration.stateTable;

/** SQLite for migration files and the `effect-orm` command. */
export const dialect: MigrationFiles.Dialect = { renderer, migrator };
export type Plan = Migration.Plan;
export const {
  BaselineError,
  DatabaseAheadError,
  DestructiveMigrationError,
  ForeignKeyError,
  StateError,
  UnsupportedChangeError,
} = Migration;
