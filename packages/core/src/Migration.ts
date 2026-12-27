/**
 * The migration engine, shared by the dialect packages.
 *
 * A migrator keeps the schema state in a table (`_effect_orm_schema`): one
 * row per applied migration, holding the database's name, the snapshot of
 * all its objects afterwards and the statements that ran. To migrate, it
 * diffs the latest stored snapshot against the declaration and asks the
 * dialect's `Renderer` for SQL:
 *
 * 1. Objects that go away, are replaced by drop-and-create, or depend on
 *    something that is, are dropped first, dependents before dependencies.
 * 2. Then, in dependency order, objects are created, altered in place, or
 *    recreated.
 *
 * So changing a table that a view reads, or a type a table uses, rebuilds
 * exactly the objects that need it. Everything runs in one transaction with
 * the state update. Changes that can lose data are refused unless
 * `allowDestructive` is set, and so is a declaration older than the database
 * unless `allowRevert` is. Changes a dialect cannot express fail with
 * `UnsupportedChangeError`. All before anything runs.
 */
import type { SqlNullable } from "./internal/wire.ts";
import { jsonText } from "./internal/json.ts";
import * as Equal from "effect/Equal";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as EffectMigrator from "effect/sql/Migrator";
import type { SqlError } from "effect/sql/SqlError";
import * as Client from "./Client.ts";
import type * as Database from "./Database.ts";
import { type Dialect, qualifiedName, quoteQualified } from "./Dialect.ts";
import * as Snapshot from "./Snapshot.ts";
import type { IndexDefinition } from "./TableIndex.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Match from "effect/Match";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

type ObjectSnapshot = Snapshot.ObjectSnapshot;

export interface KindRenderer {
  readonly create: (object: ObjectSnapshot) => ReadonlyArray<string>;
  readonly drop: (object: ObjectSnapshot) => ReadonlyArray<string>;
  /**
   * Change an object in place, keeping its dependents: `Option.some` with the
   * statements, or `Option.none()` to drop and recreate it (and its
   * dependents) instead.
   */
  readonly replace?: (
    before: ObjectSnapshot,
    after: ObjectSnapshot,
  ) => Option.Option<ReadonlyArray<string>>;
  /**
   * Whether an object holds data of its own, which dropping it (or dropping
   * and recreating it) loses. Left out: it doesn't, like a view or an index.
   */
  readonly holdsData?: (object: ObjectSnapshot) => boolean;
  /**
   * What changing the object in place with `replace` loses, each as a phrase
   * after "would", like `drop field street of composite address`. Left out:
   * nothing.
   */
  readonly losses?: (before: ObjectSnapshot, after: ObjectSnapshot) => ReadonlyArray<string>;
}

/** A renderer for a kind whose snapshots all hold a `D` definition. */
export interface TypedKindRenderer<D> {
  readonly create: (object: ObjectSnapshot & { readonly definition: D }) => ReadonlyArray<string>;
  readonly drop: (object: ObjectSnapshot & { readonly definition: D }) => ReadonlyArray<string>;
  readonly replace?: (
    before: ObjectSnapshot & { readonly definition: D },
    after: ObjectSnapshot & { readonly definition: D },
  ) => Option.Option<ReadonlyArray<string>>;
  readonly holdsData?: (object: ObjectSnapshot & { readonly definition: D }) => boolean;
  readonly losses?: (
    before: ObjectSnapshot & { readonly definition: D },
    after: ObjectSnapshot & { readonly definition: D },
  ) => ReadonlyArray<string>;
}

/**
 * A kind's renderer, typed by the definition its objects' `snapshot` writes.
 * The engine only hands a renderer snapshots of its own kind, stored by that
 * kind's `snapshot`.
 */
export const kind = <D>(renderer: TypedKindRenderer<D>): KindRenderer =>
  // SAFETY: snapshots reach a renderer only through their own `kind`, and every
  // snapshot of a kind was written by that kind's `snapshot`, which returns a `D`.
  renderer as KindRenderer;

export interface TableRenderer {
  readonly create: (table: Snapshot.TableSnapshot) => ReadonlyArray<string>;
  readonly drop: (table: Snapshot.TableSnapshot) => ReadonlyArray<string>;
  readonly alter: (
    before: Snapshot.TableSnapshot,
    after: Snapshot.TableSnapshot,
    changes: ReadonlyArray<Snapshot.ColumnChange>,
    constraints: ReadonlyArray<Snapshot.ConstraintChange>,
  ) => {
    readonly statements: ReadonlyArray<string>;
    /** Which dependents (views, indexes, triggers...) the alteration invalidates. */
    readonly invalidates: (dependent: ObjectSnapshot) => boolean;
  };
  /**
   * Whether changing a column from type `before` to `after` keeps every
   * value, or fails. When it can round, truncate or reformat one, the change
   * loses data. Left out: no type change is known to keep them.
   */
  readonly keepsValues?: (before: string, after: string) => boolean;
  /**
   * Constraints whose names no other object in the schema may have. The engine
   * renames one that goes away when another object takes its name, since that
   * object may have to be created first. Left out by a dialect without any.
   */
  readonly namedConstraints?: {
    readonly names: (table: Snapshot.TableSnapshot) => ReadonlyArray<string>;
    readonly rename: (table: Snapshot.TableSnapshot, from: string, to: string) => string;
  };
}

export interface Renderer {
  readonly dialect: Dialect;
  readonly table: TableRenderer;
  /** Renderers for other kinds. `view`, `index` and `raw` have defaults. */
  readonly kinds: globalThis.Record<string, KindRenderer>;
  /**
   * `COMMENT ON` an object, or clearing it for `undefined`. Left out by a
   * dialect that keeps no comments: they are then left out too.
   */
  readonly comment?: (o: ObjectSnapshot, text: Option.Option<string>) => ReadonlyArray<string>;
}

/** A change the dialect cannot make. Nothing was applied. */
export class UnsupportedChangeError extends Data.TaggedError("UnsupportedChangeError")<{
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

export const unsupported = (reason: string): never => {
  throw new UnsupportedChangeError({ reason });
};

/** An object's quoted, namespace-qualified name. */
export const quoteName = (dialect: Dialect, object: ObjectSnapshot): string =>
  quoteQualified(dialect, Option.fromUndefinedOr(object.namespace), object.name);

/** The renderers of the kinds every dialect renders the same way. */
export interface DefaultKinds extends Readonly<globalThis.Record<string, KindRenderer>> {
  readonly view: KindRenderer;
  readonly index: KindRenderer;
  readonly raw: KindRenderer;
}

/** The kinds every dialect renders the same way: `view`, `index` and `raw`. */
export const defaultKinds = (dialect: Dialect): DefaultKinds => {
  const q = dialect.quote;
  const qn = (o: ObjectSnapshot) => quoteName(dialect, o);
  return {
    view: {
      // SAFETY: a view's definition holds its SQL.
      create: (o) => [`CREATE VIEW ${qn(o)} AS ${(o.definition as { sql: string }).sql}`],
      drop: (o) => [`DROP VIEW IF EXISTS ${qn(o)}`],
    },
    index: {
      create: (o) => {
        // SAFETY: an index's definition is an `IndexDefinition`.
        const d = o.definition as IndexDefinition;
        const params = d.with
          ? ` WITH (${Record.toEntries(d.with)
              .map(([k, v]) => `${k} = ${Predicate.isString(v) ? dialect.literal(v) : String(v)}`)
              .join(", ")})`
          : "";
        // An index lives in its table's namespace: the name is not qualified here.
        return [
          `CREATE ${d.unique ? "UNIQUE " : ""}INDEX ${d.concurrently ? "IF NOT EXISTS " : ""}${q(o.name)} ON ${quoteQualified(dialect, Option.fromUndefinedOr(d.namespace), d.table)}${d.using ? ` USING ${d.using}` : ""} (${d.on.join(", ")})${
            d.include ? ` INCLUDE (${d.include.join(", ")})` : ""
          }${d.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""}${params}${d.where ? ` WHERE ${d.where}` : ""}`,
        ];
      },
      // Building it concurrently or not changes how it is created, not the index.
      replace: (before, after) => {
        // SAFETY: an index's definition is an `IndexDefinition`.
        const { concurrently: _b, ...b } = before.definition as IndexDefinition;
        // SAFETY: an index's definition is an `IndexDefinition`.
        const { concurrently: _a, ...a } = after.definition as IndexDefinition;
        return Equal.equals(a, b) ? Option.some([]) : Option.none();
      },
      drop: (o) => [
        // SAFETY: an index's definition is an `IndexDefinition`.
        `DROP INDEX IF EXISTS ${quoteQualified(dialect, Option.fromUndefinedOr((o.definition as IndexDefinition).namespace), o.name)}`,
      ],
    },
    raw: {
      // SAFETY: a raw object's definition holds its create and drop statements.
      create: (o) => (o.definition as { create: globalThis.Array<string> }).create,
      // SAFETY: a raw object's definition holds its create and drop statements.
      drop: (o) => (o.definition as { drop: globalThis.Array<string> }).drop,
    },
  };
};

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface Plan {
  readonly database: string;
  readonly from: Snapshot.Snapshot;
  readonly to: Snapshot.Snapshot;
  readonly changes: ReadonlyArray<Snapshot.Change>;
  /** Unchanged objects that are dropped and recreated because something they depend on changed. */
  readonly recreated: ReadonlyArray<string>;
  /** Every statement, in order. A version step runs between its `expand` and `contract`. */
  readonly statements: ReadonlyArray<string>;
  /** The version steps (`Database.add`) the database has yet to run, in order. */
  readonly steps: ReadonlyArray<PlanStep>;
  /** True when the plan can lose data: when it has `losses`. */
  readonly destructive: boolean;
  /**
   * What can lose data, one phrase each: dropped tables, columns and
   * sequences, column types that can't hold every old value, and so on.
   */
  readonly losses: ReadonlyArray<string>;
  /**
   * When the declaration is one the database has already moved on from: when
   * that older version was applied. The plan would undo everything since.
   */
  readonly revertsTo: Option.Option<Date>;
}

export interface PlanStep {
  /** The step's position in the version chain, from 1. */
  readonly step: number;
  /** The statements that run before the step: what the next version adds. */
  readonly expand: ReadonlyArray<string>;
  /** The statements that run after it: what the next version drops or changes. */
  readonly contract: ReadonlyArray<string>;
}

const same = (a: unknown, b: unknown) => Equal.equals(a, b);

/** A rendered diff: the statements to run and the objects it recreates. */
export interface Rendered {
  readonly statements: ReadonlyArray<string>;
  readonly recreated: ReadonlyArray<string>;
  /** What the statements can lose, as in `Plan.losses`. */
  readonly losses: ReadonlyArray<string>;
}

const nameIn = (o: ObjectSnapshot, name: string) =>
  qualifiedName(Option.fromUndefinedOr(o.namespace), name);
const nameOf = (o: ObjectSnapshot) => nameIn(o, o.name);

/**
 * The removed objects to drop last: those an object that stays depended on (a
 * table by a foreign key, an enum by a column), which can only go once that
 * object is altered, and whatever they themselves depended on. An object whose
 * name a new one takes has to go first all the same.
 */
const deferredDrops = (
  from: Snapshot.Snapshot,
  changes: ReadonlyArray<Snapshot.Change>,
  droppedFirst: (key: string) => boolean,
): ReadonlyArray<string> => {
  const taken = HashSet.fromIterable(
    changes.flatMap((c) =>
      Predicate.isTagged(c, "Create") && c.object.kind !== Snapshot.namespaceKind
        ? [nameOf(c.object)]
        : [],
    ),
  );
  const removed = HashSet.fromIterable(
    changes.flatMap((c) =>
      Predicate.isTagged(c, "Drop") &&
      (c.object.kind === Snapshot.namespaceKind || !HashSet.has(taken, nameOf(c.object)))
        ? [Snapshot.keyOf(c.object)]
        : [],
    ),
  );
  const deferred: globalThis.Array<string> = [];
  // Dependents come after what they depend on, so each is settled before its dependencies.
  Array.forEach(Array.reverse(from.objects), (o) => {
    const k = Snapshot.keyOf(o);
    if (droppedFirst(k) && !deferred.includes(k)) return;
    deferred.push(...o.dependsOn.filter((d) => HashSet.has(removed, d)));
  });
  return deferred;
};

/** What altering a table's columns can lose. */
const columnLosses = (
  renderer: TableRenderer,
  change: Snapshot.Change & { readonly _tag: "AlterTable" },
): ReadonlyArray<string> =>
  change.columns.flatMap((c) =>
    Match.valueTags(c, {
      AddColumn: () => [],
      DropColumn: ({ column }) => [`drop column ${change.after.name}.${column.name}`],
      AlterColumn: ({ before, after }) => {
        const column = `column ${change.after.name}.${after.name}`;
        // A generated column's values are derived from the others.
        if (before.generated !== undefined) return [];
        if (after.generated !== undefined)
          return [`replace the values of ${column} with generated ones`];
        return before.type === after.type || renderer.keepsValues?.(before.type, after.type)
          ? []
          : [
              `change ${column} from ${before.type} to ${after.type}, which may not keep every value`,
            ];
      },
    }),
  );

/** Render a diff. Throws `UnsupportedChangeError`. */
export const render = (
  renderer: Renderer,
  from: Snapshot.Snapshot,
  to: Snapshot.Snapshot,
  changes: ReadonlyArray<Snapshot.Change>,
): Rendered => {
  const kinds = { ...defaultKinds(renderer.dialect), ...renderer.kinds };
  const renderKind = (o: ObjectSnapshot): KindRenderer => {
    const k = kinds[o.kind];
    if (!k) return unsupported(`${renderer.dialect.name} has no ${o.kind} objects (${o.name})`);
    return k;
  };
  const commentOn = (o: ObjectSnapshot, text: Option.Option<string>) =>
    renderer.comment?.(o, text) ?? [];
  const create = (o: ObjectSnapshot) => [
    ...(Snapshot.isTable(o) ? renderer.table.create(o) : renderKind(o).create(o)),
    ...(o.comment !== undefined ? commentOn(o, Option.some(o.comment)) : []),
  ];
  const commentChange = (before: ObjectSnapshot, after: ObjectSnapshot) =>
    before.comment === after.comment ? [] : commentOn(after, Option.fromUndefinedOr(after.comment));
  const drop = (o: ObjectSnapshot) =>
    Snapshot.isTable(o) ? renderer.table.drop(o) : renderKind(o).drop(o);

  const key = Snapshot.keyOf;
  const dependents = MutableHashMap.empty<string, globalThis.Array<ObjectSnapshot>>();
  Array.forEach(to.objects, (o) => {
    Array.forEach(o.dependsOn, (d) => {
      MutableHashMap.set(dependents, d, [
        ...Option.getOrElse(MutableHashMap.get(dependents, d), () => []),
        o,
      ]);
    });
  });
  const oldByKey = HashSet.fromIterable(from.objects.map(key));
  const changed = HashSet.fromIterable(
    changes.map((c) =>
      key(Predicate.isTagged(c, "Create") || Predicate.isTagged(c, "Drop") ? c.object : c.after),
    ),
  );

  const dropFirst = MutableHashSet.empty<string>(); // keys of old objects to drop in phase 1
  const recreate = MutableHashSet.empty<string>(); // unchanged objects to drop and create again
  const inPlace = MutableHashMap.empty<string, ReadonlyArray<string>>();
  const alters = MutableHashMap.empty<string, ReadonlyArray<string>>();

  // Drop and recreate the dependents of `k`. Tables are never recreated: a
  // table only depends on other tables by name (foreign keys), and on types
  // that must then be changed in place.
  const invalidate = (k: string, which: (d: ObjectSnapshot) => boolean = () => true) => {
    Array.forEach(
      Option.getOrElse(MutableHashMap.get(dependents, k), () => []),
      (d) => {
        const dk = key(d);
        if (!which(d) || MutableHashSet.has(recreate, dk) || !HashSet.has(oldByKey, dk)) return;
        if (Snapshot.isTable(d)) {
          if (k.startsWith("table:")) return;
          unsupported(
            `Changing ${k} would mean recreating table ${d.name}; it can only be changed in place`,
          );
        }
        MutableHashSet.add(recreate, dk);
        MutableHashSet.add(dropFirst, dk);
        invalidate(dk);
      },
    );
  };

  // Constraints renamed out of the way of `to`, which run after the first drops.
  const renames: globalThis.Array<string> = [];
  const named = renderer.table.namedConstraints;
  const holders = to.objects.flatMap((o) =>
    [o.name, ...(named && Snapshot.isTable(o) ? named.names(o) : [])].map((name) => ({
      name: nameIn(o, name),
      holder: key(o),
    })),
  );
  /** Renames `name`, a constraint `table` gives up, if another object takes it; its name then. */
  const freeName = (table: Snapshot.TableSnapshot, name: string): string => {
    const taken = holders.some((h) => h.name === nameIn(table, name) && h.holder !== key(table));
    if (!named || !taken || !named.names(table).includes(name)) return name;
    const free = `_effect_orm_dropped_${renames.length + 1}`;
    renames.push(named.rename(table, name, free));
    return free;
  };

  Array.forEach(changes, (c) => {
    Match.valueTags(c, {
      Create: () => {},
      Drop: (ch) => {
        MutableHashSet.add(dropFirst, key(ch.object));
      },
      Replace: (ch) => {
        if (
          same(ch.before.definition, ch.after.definition) &&
          same(ch.before.dependsOn, ch.after.dependsOn)
        ) {
          // Only the comment changed.
          MutableHashMap.set(inPlace, key(ch.after), commentChange(ch.before, ch.after));
          return;
        }
        const replace = renderKind(ch.after).replace;
        const replaced = replace === undefined ? Option.none() : replace(ch.before, ch.after);
        Option.match(replaced, {
          onNone: () => {
            MutableHashSet.add(dropFirst, key(ch.before));
            invalidate(key(ch.after));
          },
          onSome: (statements) =>
            void MutableHashMap.set(inPlace, key(ch.after), [
              ...statements,
              ...commentChange(ch.before, ch.after),
            ]),
        });
      },
      AlterTable: (ch) => {
        const freed = HashMap.fromIterable(
          ch.constraints.flatMap((k) =>
            Predicate.isTagged(k, "DropConstraint")
              ? [[k.constraint.name, freeName(ch.before, k.constraint.name)] as const]
              : [],
          ),
        );
        const asNamedNow = (k: Snapshot.ConstraintSnapshot): Snapshot.ConstraintSnapshot => ({
          ...k,
          name: Option.getOrElse(HashMap.get(freed, k.name), () => k.name),
        });
        const { constraints: held, ...definition } = ch.before.definition;
        const before = {
          ...ch.before,
          definition: { ...definition, ...(held && { constraints: held.map(asNamedNow) }) },
        };
        const constraints = ch.constraints.map((k) =>
          Predicate.isTagged(k, "DropConstraint")
            ? { ...k, constraint: asNamedNow(k.constraint) }
            : k,
        );
        const r = renderer.table.alter(before, ch.after, ch.columns, constraints);
        MutableHashMap.set(alters, key(ch.after), [
          ...r.statements,
          ...commentChange(ch.before, ch.after),
        ]);
        invalidate(key(ch.after), r.invalidates);
      },
    });
  });
  // A changed object that also has to be recreated is simply dropped and created.
  Array.forEach(recreate, (k) => {
    if (HashSet.has(changed, k)) MutableHashSet.remove(recreate, k);
  });
  Array.forEach(MutableHashMap.keys(inPlace), (k) => {
    if (MutableHashSet.has(dropFirst, k)) MutableHashMap.remove(inPlace, k);
  });

  const deferred = deferredDrops(from, changes, (k) => MutableHashSet.has(dropFirst, k));
  const drops = (last: boolean): ReadonlyArray<string> =>
    Array.reverse(from.objects).flatMap((o) =>
      MutableHashSet.has(dropFirst, key(o)) && deferred.includes(key(o)) === last ? drop(o) : [],
    );

  Array.forEach(from.objects, (o) => {
    if (Snapshot.isTable(o) && MutableHashSet.has(dropFirst, key(o)) && deferred.includes(key(o)))
      Array.forEach(named?.names(o) ?? [], (name) => freeName(o, name));
  });
  const statements: globalThis.Array<string> = [...drops(false), ...renames];
  const created = HashSet.fromIterable(
    changes.flatMap((c) => (Predicate.isTagged(c, "Create") ? [key(c.object)] : [])),
  );
  Array.forEach(to.objects, (o) => {
    const k = key(o);
    if (
      HashSet.has(created, k) ||
      (MutableHashSet.has(dropFirst, k) && !MutableHashMap.has(alters, k))
    )
      statements.push(...create(o));
    else
      statements.push(
        ...Option.getOrElse(
          Option.orElse(MutableHashMap.get(inPlace, k), () => MutableHashMap.get(alters, k)),
          () => [],
        ),
      );
  });
  statements.push(...drops(true));

  const kept = HashSet.fromIterable(to.objects.map(key));
  const losses = [
    ...changes.flatMap((c) =>
      Match.valueTags(c, {
        Create: () => [],
        Drop: () => [],
        Replace: ({ before, after }) =>
          MutableHashMap.has(inPlace, key(after))
            ? (renderKind(after).losses?.(before, after) ?? [])
            : [],
        AlterTable: (ch) => columnLosses(renderer.table, ch),
      }),
    ),
    ...from.objects.flatMap((o) => {
      if (!MutableHashSet.has(dropFirst, key(o))) return [];
      if (!Snapshot.isTable(o) && !renderKind(o).holdsData?.(o)) return [];
      return HashSet.has(kept, key(o))
        ? [`recreate ${o.kind} ${o.name} without its data`]
        : [`drop ${o.kind} ${o.name}`];
    }),
  ];
  return { statements, recreated: [...recreate], losses };
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The migration can lose data. Nothing was applied. */
export class DestructiveMigrationError extends Data.TaggedError("DestructiveMigrationError")<{
  readonly database: string;
  /** What it can lose, as in `Plan.losses`. */
  readonly losses: ReadonlyArray<string>;
}> {
  override get message() {
    return `Migrating "${this.database}" would ${this.losses.join("; ")}. Pass { allowDestructive: true } to allow it.`;
  }
}

/**
 * The declaration is one the database has already moved on from, so applying
 * it would undo the migrations since: an old version of the app is running,
 * or the code was reverted. Nothing was applied. The database only knows the
 * versions applied to it, so an old declaration it never had looks new.
 */
export class DatabaseAheadError extends Data.TaggedError("DatabaseAheadError")<{
  readonly database: string;
  /** When the declaration was last applied. */
  readonly appliedAt: Date;
  /** What going back to it would change. */
  readonly changes: ReadonlyArray<Snapshot.Change>;
}> {
  override get message() {
    return `"${this.database}" has been migrated past this declaration, last applied at ${this.appliedAt.toISOString()}. Going back would ${this.changes.map(Snapshot.describe).join(", ")}. Deploy the newer declaration, or pass { allowRevert: true } to go back.`;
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
  readonly violations: ReadonlyArray<unknown>;
}> {}

/** `baseline` found migration state that differs from the declaration. Nothing was recorded. */
export class BaselineError extends Data.TaggedError("BaselineError")<{
  readonly database: string;
  readonly changes: ReadonlyArray<Snapshot.Change>;
}> {
  override get message() {
    return `"${this.database}" already has migration state, and it differs from the declaration: ${this.changes.map(Snapshot.describe).join(", ")}. Migrate it with apply instead.`;
  }
}

/** The recorded state fits no version of the database's chain. Nothing was applied. */
export class ChainStateError extends Data.TaggedError("ChainStateError")<{
  readonly database: string;
  readonly reason: string;
}> {
  override get message() {
    return `"${this.database}": ${this.reason}`;
  }
}

/**
 * Another migrator holds the migration lock, and `apply` was told not to
 * wait for it (`{ lock: "fail" }`). Nothing was applied. Like the `Locked`
 * kind of `effect/sql`'s `MigrationError`.
 */
export class LockedError extends Data.TaggedError("LockedError")<{
  readonly database: string;
}> {
  override get message() {
    return `"${this.database}": another migration is running`;
  }
}

export type MigrationError =
  | SqlError
  | DestructiveMigrationError
  | DatabaseAheadError
  | StateError
  | ForeignKeyError
  | UnsupportedChangeError
  | ChainStateError
  | LockedError;

// ---------------------------------------------------------------------------
// Migrators
// ---------------------------------------------------------------------------

export interface ApplyOptions {
  /** Allow plans that can lose data (`Plan.losses`). */
  readonly allowDestructive?: boolean;
  /**
   * Allow going back to a declaration the database has already moved on from
   * (`Plan.revertsTo`), instead of failing with `DatabaseAheadError`. Going
   * back over an added table or column drops it, which needs
   * `allowDestructive` too.
   */
  readonly allowRevert?: boolean;
  /**
   * When another migrator is running: `"wait"` for it (the default), then
   * plan against what it left, or `"fail"` with a `LockedError` at once.
   * Only dialects with a migration lock (Postgres) can tell.
   */
  readonly lock?: "wait" | "fail";
}

export interface HistoryEntry {
  readonly id: number;
  readonly statements: ReadonlyArray<string>;
  readonly appliedAt: Date;
}

export interface Migrator {
  /** What `apply` would do, without changing anything (besides creating the state table). */
  readonly plan: (
    database: Database.AnyDatabase,
  ) => Effect.Effect<
    Plan,
    SqlError | StateError | UnsupportedChangeError | ChainStateError,
    SqlClient.SqlClient
  >;
  /**
   * Migrate the database to its declaration, running the version steps it
   * has not run yet. Returns the plan that was applied.
   */
  readonly apply: <D extends Database.AnyDatabase>(
    database: D,
    options?: ApplyOptions,
  ) => Effect.Effect<
    Plan,
    MigrationError | Database.StepError<D>,
    SqlClient.SqlClient | Database.StepContext<D>
  >;
  /**
   * Record the declaration as the database's current state without running
   * anything, to take over a database that another tool (drizzle-kit, hand
   * written SQL) already brought up to date. The next `plan` is then empty.
   * When the recorded state already matches, it only records a version
   * chain's steps as run, if the database has run none. It fails with
   * `BaselineError` when the database has other recorded state. It cannot
   * tell whether the database really matches: check that first.
   */
  readonly baseline: (
    database: Database.AnyDatabase,
  ) => Effect.Effect<
    { readonly recorded: boolean; readonly snapshot: Snapshot.Snapshot },
    SqlError | StateError | BaselineError,
    SqlClient.SqlClient
  >;
  /** Migrations applied to a database, oldest first. */
  readonly history: (
    database: Database.AnyDatabase,
  ) => Effect.Effect<ReadonlyArray<HistoryEntry>, SqlError | StateError, SqlClient.SqlClient>;
}

export const stateTable = "_effect_orm_schema";

const decodeStatements = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** Which version steps each database has run. */
export const stepsTable = "_effect_orm_steps";

export interface MigratorOptions {
  readonly renderer: Renderer;
  /** `CREATE TABLE IF NOT EXISTS` for the state table, in the dialect's SQL. */
  readonly stateTableDdl: string;
  /** Wraps the whole migration, outside its transaction (e.g. to switch foreign keys off). */
  readonly around?: <A, E, R>(
    sql: SqlClient.SqlClient,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
  /** Runs first inside the transaction, e.g. to take a lock so migrations do not race. */
  readonly begin?: (sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError>;
  /**
   * Runs instead of `begin` under `{ lock: "fail" }`: take the lock if it is
   * free, and say whether it was.
   */
  readonly tryBegin?: (sql: SqlClient.SqlClient) => Effect.Effect<boolean, SqlError>;
  /** Runs inside the transaction after the statements, before the state is recorded. */
  readonly check?: (
    sql: SqlClient.SqlClient,
    database: string,
  ) => Effect.Effect<void, MigrationError>;
}

export const make = (options: MigratorOptions): Migrator => {
  const { renderer } = options;
  const d = renderer.dialect;
  const q = d.quote;
  const ensureStateTable = (sql: SqlClient.SqlClient) => sql.unsafe(options.stateTableDdl);

  const currentSnapshot = (sql: SqlClient.SqlClient, database: string) =>
    Effect.gen(function* () {
      const rows = yield* sql.unsafe<{ snapshot: string }>(
        `SELECT ${q("snapshot")} FROM ${q(stateTable)} WHERE ${q("database")} = ${d.placeholder(0)} ORDER BY ${q("id")} DESC LIMIT 1`,
        [database],
      ).withoutTransform;
      if (Array.isReadonlyArrayEmpty(rows)) return Snapshot.empty;
      return yield* Schema.decodeEffect(Snapshot.SnapshotFromJson)(
        Array.getUnsafe(rows, 0).snapshot,
      ).pipe(Effect.mapError((cause) => new StateError({ database, cause })));
    });

  /** When `to` was last applied, if the database has other state recorded since. */
  const appliedBefore = (sql: SqlClient.SqlClient, database: string, to: Snapshot.Snapshot) =>
    Effect.map(
      sql.unsafe<{ snapshot: string; applied_at: number | string }>(
        `SELECT ${q("snapshot")}, ${q("applied_at")} FROM ${q(stateTable)} WHERE ${q("database")} = ${d.placeholder(0)} ORDER BY ${q("id")} DESC`,
        [database],
      ).withoutTransform,
      (rows) => {
        // A row that no longer decodes can't be compared, so it doesn't match.
        const applied = Array.findFirst(Array.drop(rows, 1), (row) =>
          Option.exists(Schema.decodeOption(Snapshot.SnapshotFromJson)(row.snapshot), (snapshot) =>
            Array.isReadonlyArrayEmpty(Snapshot.diff(snapshot, to)),
          ),
        );
        return Option.map(applied, (row) =>
          DateTime.toDateUtc(DateTime.makeUnsafe(Number(row.applied_at))),
        );
      },
    );

  const ensureStepsTable = (sql: SqlClient.SqlClient) =>
    sql.unsafe(
      `CREATE TABLE IF NOT EXISTS ${q(stepsTable)} (${q("database")} text NOT NULL, ${q("step")} integer NOT NULL, ${q("applied_at")} bigint NOT NULL, PRIMARY KEY (${q("database")}, ${q("step")}))`,
    );

  const recordedStep = (sql: SqlClient.SqlClient, database: string) =>
    Effect.map(
      sql.unsafe<{ step: SqlNullable<number | string> }>(
        `SELECT MAX(${q("step")}) AS ${q("step")} FROM ${q(stepsTable)} WHERE ${q("database")} = ${d.placeholder(0)}`,
        [database],
      ).withoutTransform,
      (rows) =>
        rows[0]?.step === null || rows[0] === undefined ? undefined : Number(rows[0].step),
    );

  const recordStep = (sql: SqlClient.SqlClient, database: string, step: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      sql.unsafe(
        `INSERT INTO ${q(stepsTable)} (${q("database")}, ${q("step")}, ${q("applied_at")}) VALUES (${[0, 1, 2].map(d.placeholder).join(", ")})`,
        [database, step, now],
      ),
    );

  const renderEffect = (from: Snapshot.Snapshot, to: Snapshot.Snapshot) =>
    Effect.try({
      try: () => {
        const changes = Snapshot.diff(from, to);
        return { changes, ...render(renderer, from, to, changes) };
      },
      catch: (e) =>
        e instanceof UnsupportedChangeError ? e : new UnsupportedChangeError({ reason: String(e) }),
    });

  /** Where in its version chain the database is: how many steps it has run. */
  const position = (
    sql: SqlClient.SqlClient,
    database: Database.AnyDatabase,
    from: Snapshot.Snapshot,
    versions: ReadonlyArray<Snapshot.Snapshot>,
  ) =>
    Effect.gen(function* () {
      const steps = versions.length - 1;
      const recorded = yield* recordedStep(sql, database.name);
      if (recorded !== undefined) {
        if (recorded > steps) {
          return yield* new ChainStateError({
            database: database.name,
            reason: `the database has run ${recorded} version steps, but the declaration has ${steps}`,
          });
        }
        return recorded;
      }
      if (Array.isReadonlyArrayEmpty(from.objects)) return 0;
      // Migrated before it had a chain: find the version it is at. A step that
      // only moves data leaves the schema as it was, so several can match. No
      // step has run, so it is at the first.
      const at = Array.findFirst(Array.range(0, steps), (i) =>
        Array.isReadonlyArrayEmpty(Snapshot.diff(from, Array.getUnsafe(versions, i))),
      );
      if (Option.isSome(at)) return at.value;
      return yield* new ChainStateError({
        database: database.name,
        reason:
          "its recorded schema matches no version of the declaration's chain, so which steps to run is unknown. Migrate it to the first version, or baseline it.",
      });
    });

  const makePlan = (sql: SqlClient.SqlClient, database: Database.AnyDatabase) =>
    Effect.gen(function* () {
      yield* ensureStateTable(sql);
      const from = yield* currentSnapshot(sql, database.name);
      const to = Snapshot.fromDatabase(database, d);
      const chain = database.steps;
      let at = 0;
      if (Array.isReadonlyArrayNonEmpty(chain)) {
        yield* ensureStepsTable(sql);
        const versions = [...chain.map((s) => Snapshot.fromDatabase(s.before, d)), to];
        at = yield* position(sql, database, from, versions);
        if (at < chain.length) {
          const catchUp = yield* renderEffect(from, Array.getUnsafe(versions, at));
          const changes = [...catchUp.changes];
          const recreated = [...catchUp.recreated];
          const statements = [...catchUp.statements];
          const losses = [...catchUp.losses];
          // Each step's expand (to the next version, additively) and contract.
          const renderStep = Effect.fnUntraced(function* (i: number) {
            const before = Array.getUnsafe(versions, i);
            const after = Array.getUnsafe(versions, i + 1);
            const middle = Snapshot.expand(before, after);
            const expand = yield* renderEffect(before, middle);
            const contract = yield* renderEffect(middle, after);

            changes.push(...expand.changes, ...contract.changes);
            recreated.push(...expand.recreated, ...contract.recreated);
            statements.push(...expand.statements, ...contract.statements);
            losses.push(...expand.losses, ...contract.losses);
            const step: PlanStep = {
              step: i + 1,
              expand: expand.statements,
              contract: contract.statements,
            };
            return step;
          });
          const steps = yield* Effect.forEach(Array.range(at, chain.length - 1), renderStep, {
            concurrency: 1,
          });
          const plan: Plan = {
            database: database.name,
            from,
            to,
            changes,
            recreated,
            statements,
            steps,
            destructive: Array.isReadonlyArrayNonEmpty(losses),
            losses,
            // It has steps the database has yet to run, so it is newer.
            revertsTo: Option.none(),
          };
          return plan;
        }
      }
      const rendered = yield* renderEffect(from, to);

      const plan: Plan = {
        database: database.name,
        from,
        to,
        changes: rendered.changes,
        recreated: rendered.recreated,
        statements: rendered.statements,
        steps: [],
        destructive: Array.isReadonlyArrayNonEmpty(rendered.losses),
        losses: rendered.losses,
        revertsTo: Array.isReadonlyArrayEmpty(rendered.changes)
          ? Option.none()
          : yield* appliedBefore(sql, database.name, to),
      };

      return plan;
    });

  const plan: Migrator["plan"] = (database) =>
    Effect.gen(function* () {
      return yield* makePlan(yield* SqlClient.SqlClient, database);
    });

  const apply = (database: Database.AnyDatabase, applyOptions?: ApplyOptions) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const migrate = sql.withTransaction(
        Effect.gen(function* () {
          if (applyOptions?.lock === "fail" && options.tryBegin) {
            if (!(yield* options.tryBegin(sql))) {
              return yield* new LockedError({ database: database.name });
            }
          } else if (options.begin) yield* options.begin(sql);
          const p = yield* makePlan(sql, database);
          if (Array.isReadonlyArrayEmpty(p.changes) && Array.isReadonlyArrayEmpty(p.steps))
            return p;
          if (Option.isSome(p.revertsTo) && !applyOptions?.allowRevert) {
            return yield* new DatabaseAheadError({
              database: database.name,
              appliedAt: p.revertsTo.value,
              changes: p.changes,
            });
          }
          if (p.destructive && !applyOptions?.allowDestructive) {
            return yield* new DestructiveMigrationError({
              database: database.name,
              losses: p.losses,
            });
          }
          const inSteps = p.steps.reduce((n, s) => n + s.expand.length + s.contract.length, 0);
          const run = (statements: ReadonlyArray<string>) =>
            Effect.forEach(statements, (statement) => sql.unsafe(statement), {
              concurrency: 1,
              discard: true,
            });
          yield* run(p.statements.slice(0, p.statements.length - inSteps));
          const runStep = Effect.fnUntraced(function* (planned: PlanStep) {
            const step = Array.getUnsafe(database.steps, planned.step - 1);
            yield* run(planned.expand);
            const from = yield* Client.make(step.before);
            const to = yield* Client.make(step.after);
            yield* step.run(from, to).pipe(
              Effect.withSpan("effect-orm.migrate.step", {
                attributes: { "db.namespace": database.name, "effect_orm.step": planned.step },
              }),
            );
            yield* run(planned.contract);
            yield* recordStep(sql, database.name, planned.step);
          });
          yield* Effect.forEach(p.steps, runStep, { concurrency: 1, discard: true });
          if (options.check) yield* options.check(sql, database.name);
          yield* sql.unsafe(
            `INSERT INTO ${q(stateTable)} (${q("database")}, ${q("snapshot")}, ${q("statements")}, ${q("applied_at")}) VALUES (${[0, 1, 2, 3].map(d.placeholder).join(", ")})`,
            [database.name, jsonText(p.to), jsonText(p.statements), yield* Clock.currentTimeMillis],
          );

          return p;
        }),
      );
      return yield* options.around ? options.around(sql, migrate) : migrate;
    }).pipe(
      Effect.withSpan("effect-orm.migrate", { attributes: { "db.namespace": database.name } }),
    );

  /** Records every step of the chain as run, if the database has run none. Whether it did. */
  const recordChain = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    database: Database.AnyDatabase,
  ) {
    if (Array.isReadonlyArrayEmpty(database.steps)) return false;
    yield* ensureStepsTable(sql);
    if ((yield* recordedStep(sql, database.name)) !== undefined) return false;
    yield* recordStep(sql, database.name, database.steps.length);

    return true;
  });

  const baseline: Migrator["baseline"] = (database) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          if (options.begin) yield* options.begin(sql);
          yield* ensureStateTable(sql);
          const snapshot = Snapshot.fromDatabase(database, d);
          const from = yield* currentSnapshot(sql, database.name);
          if (Array.isReadonlyArrayNonEmpty(from.objects)) {
            const changes = Snapshot.diff(from, snapshot);
            if (Array.isReadonlyArrayNonEmpty(changes)) {
              return yield* new BaselineError({ database: database.name, changes });
            }
            return { recorded: yield* recordChain(sql, database), snapshot };
          }
          yield* sql.unsafe(
            `INSERT INTO ${q(stateTable)} (${q("database")}, ${q("snapshot")}, ${q("statements")}, ${q("applied_at")}) VALUES (${[0, 1, 2, 3].map(d.placeholder).join(", ")})`,
            [database.name, jsonText(snapshot), "[]", yield* Clock.currentTimeMillis],
          );
          yield* recordChain(sql, database);

          return { recorded: true, snapshot };
        }),
      );
    }).pipe(
      Effect.withSpan("effect-orm.baseline", { attributes: { "db.namespace": database.name } }),
    );

  const history: Migrator["history"] = (database) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureStateTable(sql);
      const rows = yield* sql.unsafe<{
        id: number | bigint | string;
        statements: string;
        applied_at: number | string;
      }>(
        `SELECT ${q("id")}, ${q("statements")}, ${q("applied_at")} FROM ${q(stateTable)} WHERE ${q("database")} = ${d.placeholder(0)} ORDER BY ${q("id")}`,
        [database.name],
      ).withoutTransform;
      return yield* Effect.forEach(
        rows,
        (r) =>
          decodeStatements(r.statements).pipe(
            Effect.map((statements) => ({
              id: Number(r.id),
              statements,
              appliedAt: DateTime.toDateUtc(DateTime.makeUnsafe(Number(r.applied_at))),
            })),
            Effect.mapError((cause) => new StateError({ database: database.name, cause })),
          ),
        { concurrency: 1 },
      );
    });

  return {
    plan,
    // SAFETY: a step's errors and requirements are the database's `StepError` and `StepContext`.
    apply: apply as Migrator["apply"],
    baseline,
    history,
  };
};

// ---------------------------------------------------------------------------
// effect/sql's Migrator
// ---------------------------------------------------------------------------

/**
 * A version step (`Database.add`) that runs `effect/sql` migrations: a
 * `Migrator` loader (`fromRecord`, `fromGlob`, ...), through `effect/sql`'s
 * own migrator, so they are recorded in its table (`effect_sql_migrations`
 * unless `table` says otherwise) and the ones it already ran are skipped.
 * For a project moving from `effect/sql`'s migrator: its migrations keep
 * running, in the same transaction as the rest of the migration.
 *
 *     const v2 = Database.add(v1, Database.make("app", users, posts),
 *       Migration.fromEffectMigrator({ loader: Migrator.fromRecord({ "1_backfill": backfill }) }))
 */
export const fromEffectMigrator =
  <R = never>(options: EffectMigrator.MigratorOptions<R>) =>
  (
    _from: unknown,
    _to: unknown,
  ): Effect.Effect<
    ReadonlyArray<readonly [id: number, name: string]>,
    EffectMigrator.MigrationError | SqlError,
    SqlClient.SqlClient | R
  > =>
    EffectMigrator.make({})(options);
