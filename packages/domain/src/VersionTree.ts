/**
 * Versioned content trees on Postgres. The model (`define`: levels, markers
 * and leaves) is `@thomasfosterau/effect-domain`'s `VersionTree`; this module
 * stores it: each level as a stable identity row plus an append-only version
 * table, joined up an `(id, version)` foreign-key chain, with fail-closed
 * current-version views over it. `VersionChain` writes and reads the chain.
 *
 *     const tree = VersionTree.define({
 *       work: { columns: { title: Column.text() } },
 *       book: { parent: "work", leaf: { pages: Column.integer().nullable() } },
 *       film: { parent: "work", leaf: { minutes: Column.integer().nullable() } },
 *     })
 *     const tables = VersionTree.tables(tree, { schema: catalogue, root: { pointers: ["live"] } })
 *     const views = VersionTree.views(tree, tables, { schema: catalogue, pointers: { live: ["book"] } })
 *
 *     const app = Database.make("app", catalogue, VersionTree.group(tables, views))
 *
 * What it derives:
 *
 * - The root identity table (`node`: `id`, the leaf `type`, `identityColumns`)
 *   and root version table (`node_version`: the `(id, version)` key,
 *   `action`, `timestamp`, the actor, `versionColumns`). `action` is the
 *   chain's only currency and tombstone state: `create`, `update` or `delete`.
 * - Per level, a stable table (`work`: `id` → the parent's `id`, the leaf
 *   `type`, `stableColumns`; `(id, type)` → the parent's, and a CHECK that
 *   `type` is a leaf of the level's subtree) and a version table
 *   (`work_version`: `(id, version)` → the parent's version) carrying the
 *   level's columns.
 * - Per keyed leaf, a `${leaf}_${key}` table: columns held once per
 *   `(id, version, key)`, such as a locale's translated columns.
 * - Per fact-scoped level (`kind: "fact-scoped"`), a spine version table and
 *   one `${level}_${column}` fact table per own column, keyed `(id, version)`:
 *   a version without a fact's row holds `NULL` there, so a sparse column
 *   costs nothing at the versions that leave it out.
 * - Per named pointer, an append-only `${pointer}_pointer` log: from `at` on,
 *   the pointer names a version of the node, or none.
 * - Views: per leaf its current version (`book_view`), per keyed leaf one row
 *   per key (`book_locale_view`), per pointer and leaf the version the pointer
 *   names (`book_live_view`), and per marker that asks a branch view over its
 *   leaves (`work_view`).
 *
 * Every view reads base tables only, and fails closed: a node whose head
 * version is missing a level's row yields no row, never an older one.
 *
 * A level's `refinable` hook lets a node's `type` move to a leaf further down
 * its path (the `(id, type)` keys cascade), which the lower leaf's
 * `VersionChain` `save` does. Not yet here: a level with several parents.
 */
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";
import * as HashSet from "effect/HashSet";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import * as Database from "@thomasfosterau/effect-orm/Database";
import {
  and,
  type AnyExpr,
  desc,
  eq,
  exists,
  type Expr,
  type ExprType,
  gt,
  lte,
  notExists,
  sql,
  tablesOf,
} from "@thomasfosterau/effect-orm/Expr";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import type * as SchemaObject from "@thomasfosterau/effect-orm/SchemaObject";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as View from "@thomasfosterau/effect-orm/View";
import * as Data from "effect/Data";
import { cast } from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
import * as Model from "@thomasfosterau/effect-domain/VersionTree";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import * as PgTable from "@thomasfosterau/effect-orm-pg/Table";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A tree, its tables or its views were declared inconsistently: thrown when
 * they are built, at module load, naming what to change.
 */
export class VersionTreeError extends Data.TaggedError("VersionTreeError")<{
  readonly message: string;
}> {}

const columnName = (key: string, builder: AnyColumnBuilder): string => builder.config.name ?? key;

const fail = (message: string): never => {
  throw new VersionTreeError({ message });
};

// ---------------------------------------------------------------------------
// Declaration
// ---------------------------------------------------------------------------

/** Column builders keyed by field, as a table declaration takes them. */
export type Columns = Model.Columns<AnyColumnBuilder>;

/** A leaf's keyed level: columns held once per `(id, version, key)`, such as a locale's. */
export type KeyedSpec = Model.KeyedSpec<AnyColumnBuilder>;

/**
 * One level of a tree. A `"fact-scoped"` level keeps each of its own columns
 * in a fact table of its own, keyed `(id, version)`, and its version table is
 * a spine; a version with no row in a fact table reads `NULL` there.
 */
export type LevelSpec<Parent extends string = string> = Model.LevelSpec<Parent, AnyColumnBuilder>;

/** A declaration whose every `parent` names another of its levels. */
export type Spec<S> = Model.Spec<S, AnyColumnBuilder>;

/** The leaf levels of a declaration: the values of `type`. */
export type LeafName<S> = Model.LeafName<S>;

/** The marker (non-leaf) levels of a declaration. */
export type MarkerName<S> = Model.MarkerName<S>;

/** Level `K`'s path from its branch root down to itself. */
export type PathOf<S, K> = Model.PathOf<S, K>;

/** One level, as `define` derives it. */
export type Level = Model.Level<AnyColumnBuilder>;

/** A checked tree. */
export type Tree<S> = Model.Tree<S, AnyColumnBuilder>;

/**
 * Check a tree and derive its levels: effect-domain's `VersionTree.define`,
 * with each column's stored name (`.named(...)`) checked as well as its key.
 * Throws effect-domain's `DeclarationError` for a malformed tree.
 */
export const define = <const S extends Spec<S>>(spec: S): Tree<S> =>
  Model.define<S, AnyColumnBuilder>(spec, {
    columnName,
  });

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const idKey = () => Column.uuid().primaryKey();
const idColumn = () => Column.uuid();
const versionColumn = () => Column.bigint();
const typeColumn = () => Column.text();
const actionColumn = () => Column.literals(VERSION_ACTIONS);
const timestampColumn = () => Column.timestamp().defaultSql(Column.nowSql);
const actorColumn = () => Column.text().nullable();
/** The default actor column: nullable text. */
export type DefaultActor = ReturnType<typeof actorColumn>;
const seqColumn = () => Column.bigint().autoIncrement();
const pointerVersionColumn = () => Column.bigint().nullable();

/** What a version records: the node's creation, an edit, or its tombstone. */
export type VersionAction = Model.VersionAction;

/** The values of `VersionAction`, in CHECK order. */
export const VERSION_ACTIONS = Model.versionActions;

type Simplify<A> = { [K in keyof A]: A[K] } & {};

/** A Postgres table named `N` of the column builders `B`. */
export type TableOf<N extends string, B> = PgTable.Of<Table.Table<N, Table.BindColumns<N, B>>>;

/** The root identity table's columns: `id`, the leaf `type`, then the extras. */
export type IdentityColumns<IE> = {
  readonly id: ReturnType<typeof idKey>;
  readonly type: ReturnType<typeof typeColumn>;
} & IE;

/** The root version table's columns: the `(id, version)` key, `action`, `timestamp`, the actor, then the extras. */
export type RootVersionColumns<VE, A extends AnyColumnBuilder = DefaultActor> = {
  readonly id: ReturnType<typeof idColumn>;
  readonly version: ReturnType<typeof versionColumn>;
  readonly action: ReturnType<typeof actionColumn>;
  readonly timestamp: ReturnType<typeof timestampColumn>;
  readonly actor: A;
} & VE;

/** A level's stable table columns: `id`, the leaf `type`, then its `stableColumns`. */
export type StableColumns<X> = {
  readonly id: ReturnType<typeof idKey>;
  readonly type: ReturnType<typeof typeColumn>;
} & X;

/** A level's version table columns: the `(id, version)` key, then the level's own. */
export type VersionColumns<X> = {
  readonly id: ReturnType<typeof idColumn>;
  readonly version: ReturnType<typeof versionColumn>;
} & X;

/** A keyed table's columns: the `(id, version)` key, the key, then the keyed columns. */
export type KeyedColumns<N extends string, X> = VersionColumns<
  { readonly [Q in N]: ReturnType<typeof typeColumn> } & X
>;

/** A pointer log's columns. */
export interface PointerColumns<A extends AnyColumnBuilder = DefaultActor> {
  /** The log's order. */
  readonly seq: ReturnType<typeof seqColumn>;
  readonly id: ReturnType<typeof idColumn>;
  /** The version the pointer names from `at` on; `NULL` clears it. */
  readonly version: ReturnType<typeof pointerVersionColumn>;
  /** When the fact takes effect. */
  readonly at: ReturnType<typeof timestampColumn>;
  readonly actor: A;
  /** When the fact was written. */
  readonly recordedAt: ReturnType<typeof timestampColumn>;
}

/** Hand-written additions to one level. */
export interface LevelHooks {
  /** Version-table columns a tree column can't carry (a generated column, a foreign key). */
  readonly columns?: Columns;
  /** Version-table constraints, after the generated key and foreign key. */
  readonly constraints?: (table: any) => ReadonlyArray<Constraint.AnyConstraint>;
  /**
   * Stable-table columns: facts written once, at create (an external key),
   * and shown in every view whose path reaches the level.
   */
  readonly stableColumns?: Columns;
  /** Stable-table constraints: where a key unique across the level's nodes goes. */
  readonly stableConstraints?: (table: any) => ReadonlyArray<Constraint.AnyConstraint>;
  /**
   * The `(id, type)` foreign key of this level and of every level below it
   * gets `ON UPDATE CASCADE`, so a node's `type` can be moved to a leaf
   * further down its path in one `UPDATE` of the identity row.
   */
  readonly refinable?: boolean;
}

/** The root tables' names, extra columns and pointers. */
export interface RootConfig<
  IE extends Columns,
  VE extends Columns,
  P extends string,
  I extends string,
  V extends string,
  A extends AnyColumnBuilder = DefaultActor,
> {
  /** The identity table's name; `node` when absent. */
  readonly identity?: I;
  /** The root version table's name; `${identity}_version` when absent. */
  readonly version?: V;
  /** Extra identity columns (a `slug`). */
  readonly identityColumns?: IE;
  /** Identity-table constraints, after `UNIQUE (id, type)`. */
  readonly identityConstraints?: (table: any) => ReadonlyArray<Constraint.AnyConstraint>;
  /** Root version-table constraints, after its primary key and `action` check. */
  readonly versionConstraints?: (table: any) => ReadonlyArray<Constraint.AnyConstraint>;
  /** Extra root version columns, written per version (who proposed it). */
  readonly versionColumns?: VE;
  /** The actor column's SQL name or builder; nullable text named `actor` when absent. */
  readonly actorColumn?: string | A;
  /** Named pointers into each node's chain (`["live"]`), one log each. */
  readonly pointers?: ReadonlyArray<P>;
}

/** What `tables` takes. */
export interface TablesConfig<
  H,
  IE extends Columns,
  VE extends Columns,
  P extends string,
  I extends string,
  V extends string,
  A extends AnyColumnBuilder = DefaultActor,
> {
  /** The schema every table is created in; `public` when absent. */
  readonly schema?: PgSchema;
  readonly root?: RootConfig<IE, VE, P, I, V, A>;
  /** Per-level additions, by level name. */
  readonly levels?: H;
}

type Member<A, K, D = {}> = K extends keyof A ? Exclude<A[K], undefined> : D;
type OwnColumns<S, K> = Member<S[K & keyof S], "columns"> & Member<S[K & keyof S], "leaf">;
type HookColumns<H, K, P extends "columns" | "stableColumns"> = Member<Member<H, K>, P>;
type KeyedName<S, K> =
  Member<S[K & keyof S], "keyed"> extends {
    readonly name: infer N extends string;
  }
    ? N
    : never;
type KeyedOwn<S, K> = Member<Member<S[K & keyof S], "keyed">, "columns">;
type IsFactScoped<S, K> = Member<S[K & keyof S], "kind"> extends "fact-scoped" ? true : false;
/** The own columns a level's version table carries: none for a fact-scoped level. */
type VersionOwn<S, K> = IsFactScoped<S, K> extends true ? {} : OwnColumns<S, K>;

/** A fact table's columns: the `(id, version)` key, then the one fact. */
export type FactColumns<F extends PropertyKey, B> = VersionColumns<{ readonly [Q in F]: B }>;

/** A fact-scoped level's fact tables, by field; `{}` for any other level. */
export type LevelFacts<S, K extends string> =
  IsFactScoped<S, K> extends true
    ? {
        readonly [F in keyof OwnColumns<S, K> & string]: TableOf<
          `${K}_${string}`,
          FactColumns<F, OwnColumns<S, K>[F]>
        >;
      }
    : {};

/** Level `K`'s stable and version tables. */
export interface LevelTables<S, H, K extends string> {
  readonly stable: TableOf<K, StableColumns<HookColumns<H, K, "stableColumns">>>;
  readonly version: TableOf<
    `${K}_version`,
    VersionColumns<VersionOwn<S, K> & HookColumns<H, K, "columns">>
  >;
}

/** Everything `tables` derives. */
export interface Tables<
  S,
  H = {},
  IE = {},
  VE = {},
  P extends string = never,
  I extends string = "node",
  V extends string = `${I}_version`,
  A extends AnyColumnBuilder = DefaultActor,
> {
  readonly root: {
    readonly identity: TableOf<I, IdentityColumns<IE>>;
    readonly version: TableOf<V, RootVersionColumns<VE, A>>;
  };
  readonly levels: { readonly [K in keyof S & string]: LevelTables<S, H, K> };
  /** Every level's fact tables, by level then field; `{}` for a level that is not fact-scoped. */
  readonly facts: { readonly [K in keyof S & string]: LevelFacts<S, K> };
  readonly keyed: {
    readonly [K in LeafName<S> as [KeyedName<S, K>] extends [never] ? never : K]: TableOf<
      `${K}_${KeyedName<S, K>}`,
      KeyedColumns<KeyedName<S, K>, KeyedOwn<S, K>>
    >;
  };
  readonly pointers: { readonly [N in P]: TableOf<`${N}_pointer`, PointerColumns<A>> };
  /** The pointer logs' `(id, seq)` indexes. */
  readonly indexes: ReadonlyArray<SchemaObject.SchemaObject>;
}

/** The shape of `tables`' output that `views` and `VersionChain` read. */
export interface AnyTables {
  readonly root: { readonly identity: Table.AnyTable; readonly version: Table.AnyTable };
  readonly levels: Readonly<
    globalThis.Record<string, { readonly stable: Table.AnyTable; readonly version: Table.AnyTable }>
  >;
  readonly facts: Readonly<
    globalThis.Record<string, Readonly<globalThis.Record<string, Table.AnyTable>>>
  >;
  readonly keyed: Readonly<globalThis.Record<string, Table.AnyTable>>;
  readonly pointers: Readonly<globalThis.Record<string, Table.AnyTable>>;
  readonly indexes: ReadonlyArray<SchemaObject.SchemaObject>;
}

/** A table's column `key`; throws `VersionTreeError` for a table not built by `tables`. */
export const columnOf = (table: Table.AnyTable, key: string): Table.AnyColumn =>
  Table.getColumns(table)[key] ??
  fail(
    `table "${Table.getName(table)}" has no "${key}" column; was it built by VersionTree.tables?`,
  );

const keysOf = (columns?: Columns): ReadonlyArray<string> => Record.keys(columns ?? {});

const rejectShared = (
  target: string,
  existing: { readonly source: string; readonly keys: ReadonlyArray<string> },
  injected: { readonly source: string; readonly keys: ReadonlyArray<string> },
): void => {
  Array.forEach(injected.keys, (key) => {
    if (existing.keys.includes(key)) {
      fail(
        `${target} gets "${key}" from both ${existing.source} and ${injected.source}; rename the ${injected.source} key`,
      );
    }
  });
};

const inList = (column: AnyExpr, values: ReadonlyArray<string>) =>
  sql`${column} IN (${sql.join(
    values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`)),
    ", ",
  )})`;

/**
 * Derive a tree's tables. Constraint names are canonical: `${table}_pkey`,
 * `${level}_id_type_unique`, `${level}_id_type_fk`, `${level}_type_valid`,
 * `${level}_version_${parent}_fk`. Throws `VersionTreeError` for an extra
 * column whose key the table already has, a stable column a level's version
 * table also has, or two tables sharing a name.
 */
export function tables<
  S,
  const H extends { readonly [K in keyof S]?: LevelHooks } = {},
  const IE extends Columns = {},
  const VE extends Columns = {},
  const P extends string = never,
  const I extends string = "node",
  const V extends string = `${I}_version`,
  const A extends AnyColumnBuilder = never,
>(
  tree: Tree<S>,
  config: TablesConfig<H, IE, VE, P, I, V, A> & {
    readonly root: { readonly actorColumn: A };
  },
): Tables<S, H, IE, VE, P, I, V, A>;
export function tables<
  S,
  const H extends { readonly [K in keyof S]?: LevelHooks } = {},
  const IE extends Columns = {},
  const VE extends Columns = {},
  const P extends string = never,
  const I extends string = "node",
  const V extends string = `${I}_version`,
>(
  tree: Tree<S>,
  config?: TablesConfig<H, IE, VE, P, I, V, DefaultActor>,
): Tables<S, H, IE, VE, P, I, V, DefaultActor>;
export function tables<
  S,
  const H extends { readonly [K in keyof S]?: LevelHooks } = {},
  const IE extends Columns = {},
  const VE extends Columns = {},
  const P extends string = never,
  const I extends string = "node",
  const V extends string = `${I}_version`,
  const A extends AnyColumnBuilder = DefaultActor,
>(
  tree: Tree<S>,
  config: TablesConfig<H, IE, VE, P, I, V, A> = {},
): Tables<S, H, IE, VE, P, I, V, A> {
  // Untyped here: every table is built from the runtime tree, and named by
  // `Tables` on the way out.
  // SAFETY: both builders make a Postgres table from a name, columns and constraints; the runtime
  // tree decides the columns, so they are typed loosely here.
  const make = (config.schema ? config.schema.table : PgTable.make) as (
    name: string,
    columns: Columns,
    constraints: (table: any) => ReadonlyArray<Constraint.AnyConstraint>,
  ) => Table.AnyTable;
  const root = config.root ?? {};
  const identityName = root.identity ?? "node";
  const versionName = root.version ?? `${identityName}_version`;
  const configuredActorColumn = () => {
    const builder =
      root.actorColumn === undefined || Predicate.isString(root.actorColumn)
        ? actorColumn()
        : root.actorColumn;
    const name = Predicate.isString(root.actorColumn)
      ? root.actorColumn
      : (builder.config.name ?? "actor");
    return builder.named(name);
  };
  // SAFETY: `config.levels` is keyed by level name, and each entry holds that level's hooks.
  const hooks = (config.levels ?? {}) as Readonly<globalThis.Record<string, LevelHooks>>;

  rejectShared(
    `table "${identityName}"`,
    { source: "the identity table's own columns", keys: ["id", "type"] },
    { source: "root.identityColumns", keys: keysOf(root.identityColumns) },
  );
  rejectShared(
    `table "${versionName}"`,
    {
      source: "the root version table's own columns",
      keys: ["id", "version", "action", "timestamp", "actor"],
    },
    { source: "root.versionColumns", keys: keysOf(root.versionColumns) },
  );

  const identity: Table.AnyTable = make(
    identityName,
    { id: idKey().defaultSql("gen_random_uuid()"), type: typeColumn(), ...root.identityColumns },
    (target: any) => [
      Constraint.unique(`${identityName}_id_type_unique`).on(target.id, target.type),
      ...(root.identityConstraints?.(target) ?? []),
    ],
  );
  const identityId = columnOf(identity, "id");
  const version: Table.AnyTable = make(
    versionName,
    {
      // SAFETY: the identity table's `id` has the type of every chain's `id` column.
      id: idColumn().references(() => identityId as any, { onDelete: "cascade" }),
      version: versionColumn(),
      action: actionColumn(),
      timestamp: timestampColumn(),
      actor: configuredActorColumn(),
      ...root.versionColumns,
    },
    (target: any) => [
      Constraint.primaryKey({ name: `${versionName}_pkey`, columns: [target.id, target.version] }),
      Constraint.check(`${versionName}_action_valid`, inList(target.action, VERSION_ACTIONS)),
      ...(root.versionConstraints?.(target) ?? []),
    ],
  );

  interface Built {
    readonly stable: Table.AnyTable;
    readonly version: Table.AnyTable;
  }
  const built = MutableHashMap.empty<string, Built>();
  const builtOf = (name: string): Built =>
    Option.getOrElse(MutableHashMap.get(built, name), () =>
      fail(`level "${name}" is built after a level that needs it`),
    );
  // Parents first, so a level's parent tables exist when it is built.
  const ordered = Array.sort(
    tree.levels,
    Order.mapInput(Order.Number, (level: (typeof tree.levels)[number]) => level.ancestors.length),
  );
  Array.forEach(ordered, (level) => {
    const parent = Option.match(level.parent, {
      onNone: () => ({ name: identityName, stable: identity, version }),
      onSome: (name) => ({ name, ...builtOf(name) }),
    });
    const hook = hooks[level.name] ?? {};
    const own = level.columns;
    const versionOwn = level.factScoped ? {} : own;
    rejectShared(
      `table "${level.name}_version"`,
      { source: `level "${level.name}"'s columns`, keys: ["id", "version", ...Record.keys(own)] },
      { source: `levels.${level.name}.columns`, keys: keysOf(hook.columns) },
    );
    rejectShared(
      `table "${level.name}"`,
      { source: "the stable table's own columns", keys: ["id", "type"] },
      { source: `levels.${level.name}.stableColumns`, keys: keysOf(hook.stableColumns) },
    );
    // Both tables reach every view through the level, under their keys.
    rejectShared(
      `level "${level.name}"`,
      {
        source: `level "${level.name}"'s version columns`,
        keys: ["version", ...Record.keys(own), ...keysOf(hook.columns)],
      },
      { source: `levels.${level.name}.stableColumns`, keys: keysOf(hook.stableColumns) },
    );
    const parentId = columnOf(parent.stable, "id");
    const parentType = columnOf(parent.stable, "type");
    const stable: Table.AnyTable = make(
      level.name,
      {
        // SAFETY: the parent's `id` has the type of every chain's `id` column.
        id: idKey().references(() => parentId as any, { onDelete: "cascade" }),
        type: typeColumn(),
        ...hook.stableColumns,
      },
      (target: any) => [
        Constraint.unique(`${level.name}_id_type_unique`).on(target.id, target.type),
        Constraint.foreignKey({
          name: `${level.name}_id_type_fk`,
          columns: [target.id, target.type],
          // SAFETY: the parent's `(id, type)` key has the same column types as this level's.
          foreignColumns: [parentId, parentType] as any,
          ...definedKeys({
            onUpdate: [...level.ancestors, level.name].some(
              (name) => hooks[name]?.refinable === true,
            )
              ? ("cascade" as const)
              : undefined,
          }),
        }),
        Constraint.check(`${level.name}_type_valid`, inList(target.type, level.subtreeLeaves)),
        ...(hook.stableConstraints?.(target) ?? []),
      ],
    );
    const stableId = columnOf(stable, "id");
    const parentVersion = parent.version;
    const levelVersion: Table.AnyTable = make(
      `${level.name}_version`,
      {
        // SAFETY: the stable table's `id` has the type of every chain's `id` column.
        id: idColumn().references(() => stableId as any, {
          onDelete: "cascade",
          onUpdate: "cascade",
        }),
        version: versionColumn(),
        ...versionOwn,
        ...hook.columns,
      },
      (target: any) => [
        Constraint.primaryKey({
          name: `${level.name}_version_pkey`,
          columns: [target.id, target.version],
        }),
        // Cascade, as the stable `id` key does: deleting a node deletes its
        // root version rows, which this key would otherwise refuse.
        Constraint.foreignKey({
          name: `${level.name}_version_${Table.getName(parentVersion)}_fk`,
          columns: [target.id, target.version],
          // SAFETY: the parent version table's `(id, version)` has the same column types as this
          // one's.
          foreignColumns: [
            columnOf(parentVersion, "id"),
            columnOf(parentVersion, "version"),
          ] as any,
          onDelete: "cascade",
        }),
        ...(hook.constraints?.(target) ?? []),
      ],
    );
    MutableHashMap.set(built, level.name, { stable, version: levelVersion });
  });

  const facts: globalThis.Record<string, globalThis.Record<string, Table.AnyTable>> = {};
  Array.forEach(tree.levels, (level) => {
    const levelFacts: globalThis.Record<string, Table.AnyTable> = {};
    facts[level.name] = levelFacts;
    if (!level.factScoped) return;
    const levelVersion = builtOf(level.name).version;
    Array.forEach(Record.toEntries(level.columns), ([key, builder]) => {
      const name = `${level.name}_${columnName(key, builder)}`;
      levelFacts[key] = make(
        name,
        { id: idColumn(), version: versionColumn(), [key]: builder },
        (target: any) => [
          Constraint.primaryKey({ name: `${name}_pkey`, columns: [target.id, target.version] }),
          Constraint.foreignKey({
            name: `${name}_${Table.getName(levelVersion)}_fk`,
            columns: [target.id, target.version],
            // SAFETY: the level version table's `(id, version)` has the same column types as the
            // fact table's.
            foreignColumns: [
              columnOf(levelVersion, "id"),
              columnOf(levelVersion, "version"),
            ] as any,
            onDelete: "cascade",
          }),
        ],
      );
    });
  });

  const keyed: globalThis.Record<string, Table.AnyTable> = {};
  Array.forEach(tree.levels, (level) => {
    if (Option.isNone(level.keyed)) return;
    const spec = level.keyed.value;
    const leafVersion = builtOf(level.name).version;
    const name = `${level.name}_${spec.name}`;
    const key = spec.name;
    keyed[level.name] = make(
      name,
      {
        id: idColumn(),
        version: versionColumn(),
        [key]: typeColumn(),
        ...spec.columns,
      },
      (target: any) => [
        Constraint.primaryKey({
          name: `${name}_pkey`,
          columns: [target.id, target.version, target[key]],
        }),
        Constraint.foreignKey({
          name: `${name}_${Table.getName(leafVersion)}_fk`,
          columns: [target.id, target.version],
          // SAFETY: the leaf version table's `(id, version)` has the same column types as the keyed
          // table's.
          foreignColumns: [columnOf(leafVersion, "id"), columnOf(leafVersion, "version")] as any,
          onDelete: "cascade",
        }),
      ],
    );
  });

  const pointers: globalThis.Record<string, Table.AnyTable> = {};
  const indexes: globalThis.Array<SchemaObject.SchemaObject> = [];
  Array.forEach(root.pointers ?? [], (pointer) => {
    const name = `${pointer}_pointer`;
    const log: Table.AnyTable = make(
      name,
      {
        seq: seqColumn(),
        // SAFETY: the identity table's `id` has the type of every chain's `id` column.
        id: idColumn().references(() => identityId as any, { onDelete: "cascade" }),
        version: pointerVersionColumn(),
        at: timestampColumn(),
        actor: configuredActorColumn(),
        recordedAt: timestampColumn().named("recorded_at"),
      },
      (target: any) => [
        Constraint.foreignKey({
          name: `${name}_${versionName}_fk`,
          columns: [target.id, target.version],
          // SAFETY: the version table's `(id, version)` has the same column types as the pointer
          // log's.
          foreignColumns: [columnOf(version, "id"), columnOf(version, "version")] as any,
          onDelete: "cascade",
        }),
      ],
    );
    pointers[pointer] = log;
    indexes.push(
      Index.make(`${name}_id_seq_idx`, log, [columnOf(log, "id"), columnOf(log, "seq")]),
    );
  });

  const all = [
    identity,
    version,
    ...[...MutableHashMap.values(built)].flatMap(({ stable, version: versionTable }) => [
      stable,
      versionTable,
    ]),
    ...Record.values(facts).flatMap((level) => Record.values(level)),
    ...Record.values(keyed),
    ...Record.values(pointers),
  ];
  const seen = MutableHashSet.empty<string>();
  Array.forEach(all, (table) => {
    const name = Table.getName(table);
    if (MutableHashSet.has(seen, name)) {
      fail(`two of the tree's tables are named "${name}"; rename a level, key or pointer`);
    }
    MutableHashSet.add(seen, name);
  });

  // SAFETY: every level, fact, key and pointer of `tree` was built above under its own name, as `Tables` maps them.
  return cast<object, Tables<S, H, IE, VE, P, I, V, A>>({
    root: { identity, version },
    levels: Record.fromEntries(tree.levels.map((level) => [level.name, builtOf(level.name)])),
    facts,
    keyed,
    pointers,
    indexes,
  });
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

type ColumnsOf<T> = T extends Table.AnyTable ? Table.Select<T> : never;
type Row<T, Drop extends string> = Omit<ColumnsOf<T>, Drop>;
type TablesOfLevel<T extends AnyTables, L> = L extends keyof T["levels"] ? T["levels"][L] : never;

type FactsOfLevel<T extends AnyTables, L> = L extends keyof T["facts"] ? T["facts"][L] : {};

/** A value a view's outer join may leave as NULL, which decodes to `Option.none()`. */
type Nullable<X> = [X] extends [never]
  ? never
  : X extends Option.Option<any>
    ? X
    : Option.Option<X>;

/** A fact-scoped level's facts in a row: each an `Option`, as a version may lack its row. */
export type FactRow<T extends AnyTables, L> = {
  readonly [F in keyof FactsOfLevel<T, L> & string]: Nullable<
    F extends keyof ColumnsOf<FactsOfLevel<T, L>[F]> ? ColumnsOf<FactsOfLevel<T, L>[F]>[F] : never
  >;
};

/** What one level adds to a view: its stable extras, its version columns, then its facts. */
type LevelRow<T extends AnyTables, L> = Row<TablesOfLevel<T, L>["stable"], "id" | "type"> &
  Row<TablesOfLevel<T, L>["version"], "id" | "version"> &
  FactRow<T, L>;

type PathRow<T extends AnyTables, P> = P extends readonly [infer L, ...infer Rest]
  ? LevelRow<T, L> & PathRow<T, Rest>
  : {};

/** The columns every view opens with. */
export interface HeadRow {
  readonly id: string;
  readonly version: bigint;
  readonly action: VersionAction;
}

/** The columns every view closes with. */
export interface TimestampsRow {
  /** When the version shown was written. */
  readonly timestamp: DateTime.Utc;
  /** When version 0 was written; a level's own `createdAt` column takes its place. */
  readonly createdAt: DateTime.Utc;
}

/** The timestamps of a view over levels whose row is `Path`. */
export type TimestampsBeside<Path> = Omit<TimestampsRow, "createdAt" & keyof Path>;

type IdentityRow<T extends AnyTables> = Row<T["root"]["identity"], "id" | "type">;

/** A leaf view's row: the head, the identity extras, every level on the path, the timestamps. */
export type LeafRow<S, T extends AnyTables, K> = Simplify<
  HeadRow & IdentityRow<T> & PathRow<T, PathOf<S, K>> & TimestampsBeside<PathRow<T, PathOf<S, K>>>
>;

type KeyedRow<T extends AnyTables, K> = K extends keyof T["keyed"]
  ? {
      readonly [C in keyof Row<T["keyed"][K], "id" | "version">]: Nullable<
        Row<T["keyed"][K], "id" | "version">[C]
      >;
    }
  : {};

type PointerRow<N> = { readonly [Q in `${N & string}At`]: DateTime.Utc };

type ProjectedRow<P> =
  P extends Readonly<globalThis.Record<string, AnyExpr>>
    ? { readonly [C in keyof P]: ExprType<P[C]> }
    : {};

/** A branch view's row: the head, the leaf `type`, the identity extras, the branch's path, the timestamps, then `project`'s columns. */
export type BranchRow<S, T extends AnyTables, K, P> = Simplify<
  HeadRow & { readonly type: string } & IdentityRow<T> &
    PathRow<T, PathOf<S, K>> &
    TimestampsBeside<PathRow<T, PathOf<S, K>>> &
    ProjectedRow<P>
>;

/** One branch view's options. */
export interface BranchConfig<P> {
  /**
   * Columns per leaf (a search vector), from the leaf's name and every column
   * on its path. Return the same keys for every leaf: each becomes a `CASE`
   * on the row's `type`, decoded as the first leaf's.
   */
  readonly project?: (leaf: string, columns: Readonly<globalThis.Record<string, AnyExpr>>) => P;
}

/** What `views` takes. */
export interface ViewsConfig<B, PV, N = {}> {
  /** The schema every view is created in; `public` when absent. */
  readonly schema?: PgSchema;
  /** Per pointer, the leaves that get a view at the version it names. */
  readonly pointers?: PV;
  /** The markers that get a branch view, each `true` or its options. */
  readonly branches?: { readonly [K in keyof B]: true | BranchConfig<B[K]> };
  /**
   * Other names for some views, by the name each would have:
   * `{ book_view: "current_book" }`.
   */
  readonly names?: N;
}

/** The name of the view that `views` calls `Name`, unless `names` renames it. */
export type ViewName<N, Name extends string> = Name extends keyof N
  ? N[Name] extends string
    ? N[Name]
    : Name
  : Name;

type PointerLeaves<PV, N> = N extends keyof PV
  ? PV[N] extends ReadonlyArray<infer L extends string>
    ? L
    : never
  : never;

/** Everything `views` derives. */
export interface Views<S, T extends AnyTables, B = {}, PV = {}, N = {}> {
  /** Every leaf's current version (`${leaf}_view`). */
  readonly leaves: {
    readonly [K in LeafName<S>]: View.View<ViewName<N, `${K}_view`>, LeafRow<S, T, K>>;
  };
  /**
   * Every keyed leaf's current version, one row per key it carries
   * (`${leaf}_${key}_view`), and one row with a `NULL` key when it carries none.
   */
  readonly keyed: {
    readonly [K in LeafName<S> & keyof T["keyed"]]: View.View<
      ViewName<N, `${K}_${KeyedName<S, K>}_view`>,
      Simplify<LeafRow<S, T, K> & KeyedRow<T, K>>
    >;
  };
  /**
   * Per pointer, its leaves at the version it names (`${leaf}_${pointer}_view`
   * and, keyed, `${leaf}_${key}_${pointer}_view`), with when the fact took
   * effect (`${pointer}At`) and the head's `action`, so a tombstone shows.
   */
  readonly pointers: {
    readonly [P in keyof PV & string]: {
      readonly leaves: {
        readonly [K in PointerLeaves<PV, P> & LeafName<S>]: View.View<
          ViewName<N, `${K}_${P}_view`>,
          Simplify<LeafRow<S, T, K> & PointerRow<P>>
        >;
      };
      readonly keyed: {
        readonly [K in PointerLeaves<PV, P> & LeafName<S> & keyof T["keyed"]]: View.View<
          ViewName<N, `${K}_${KeyedName<S, K>}_${P}_view`>,
          Simplify<LeafRow<S, T, K> & KeyedRow<T, K> & PointerRow<P>>
        >;
      };
    };
  };
  /** Every requested marker's branch view (`${marker}_view`): one row per node of its leaves. */
  readonly branches: {
    readonly [K in keyof B & MarkerName<S>]: View.View<
      ViewName<N, `${K}_view`>,
      BranchRow<S, T, K, B[K]>
    >;
  };
}

type Selection = globalThis.Record<string, AnyExpr>;

/** An open select of a view definition: the builder is untyped here. */
type Query = any;

const columnsBut = (table: Table.AnyTable, drop: ReadonlyArray<string>): Selection =>
  Record.fromEntries(
    Record.toEntries(Table.getColumns(table)).filter(([key]) => !drop.includes(key)),
  );
const atKey = (id: AnyExpr, version: AnyExpr) => (table: Table.AnyTable) =>
  and(eq(id, columnOf(table, "id")), eq(version, columnOf(table, "version")));
const onId = (id: AnyExpr) => (table: Table.AnyTable) => eq(id, columnOf(table, "id"));

/**
 * Derive a tree's views. Each leaf view drives from the leaf's version
 * table and keeps a row only where no newer root version of the node exists
 * (an anti-join on the root's primary key, so a filter or `LIMIT` applies
 * before any aggregate); it joins the root version row, the identity row, the
 * birth row (for `createdAt`) and every other level on the path at the same
 * `(id, version)`, so a head missing a level's row yields no row. A tombstone
 * yields its row with `action = 'delete'`. A level's own `createdAt` column is
 * the view's, in place of the birth row's.
 *
 * A branch view drives from the marker's version table, LEFT JOINs only the
 * tables below the marker that `project` reads, and keeps a row only when
 * every level on the path to the leaf its `type` names has a row at the head.
 *
 * Throws `VersionTreeError` for a `branches` entry that is not a marker, a
 * `pointers` entry that names no pointer log or no leaf, a `project` whose
 * keys differ between leaves, a column key two of a view's sources share, or
 * `names` that rename no view or leave two with one name.
 */
export const views = <
  S,
  T extends AnyTables,
  const B extends { readonly [K in keyof B]: K extends MarkerName<S> ? unknown : never } = {},
  const PV extends {
    readonly [N in keyof PV]: N extends keyof T["pointers"] ? ReadonlyArray<LeafName<S>> : never;
  } = {},
  const N extends Readonly<globalThis.Record<string, string>> = {},
>(
  tree: Tree<S>,
  treeTables: T,
  config: ViewsConfig<B, PV, N> = {},
): Views<S, T, B, PV, N> => {
  const names: Readonly<globalThis.Record<string, string>> = config.names ?? {};
  // The views made, by the name each took: what `names` calls it, or its own.
  const made = MutableHashMap.empty<string, string>();
  const makeView = (derived: string, defineView: (q: View.QueryBuilders) => Query) => {
    const name = Option.getOrElse(Record.get(names, derived), () => derived);
    Option.map(MutableHashMap.get(made, name), (taken) =>
      fail(`two views would be named "${name}": "${taken}" and "${derived}"`),
    );
    MutableHashMap.set(made, name, derived);
    return config.schema ? config.schema.view(name, defineView) : View.make(name, defineView);
  };
  const identity = treeTables.root.identity;
  const rootVersion = treeTables.root.version;
  const levelTables = (name: string) =>
    treeTables.levels[name] ??
    fail(`level "${name}" has no tables; were they built from this tree?`);
  const pathOf = (name: string) => [...tree.level(name).ancestors, name];
  const identityExtras = columnsBut(identity, ["id", "type"]);
  const stableExtras = (name: string) => columnsBut(levelTables(name).stable, ["id", "type"]);
  const factsOf = (name: string): Readonly<globalThis.Record<string, Table.AnyTable>> =>
    treeTables.facts[name] ?? {};
  /** A level's version columns, then its facts (LEFT JOINed: `NULL` where a version has no row). */
  const versionColumns = (name: string) => ({
    ...columnsBut(levelTables(name).version, ["id", "version"]),
    ...Record.fromEntries(
      Record.toEntries(factsOf(name)).map(([key, factTable]) => [key, columnOf(factTable, key)]),
    ),
  });
  const factTables = (levels: ReadonlyArray<string>) =>
    levels.flatMap((name) => Record.values(factsOf(name)));
  const withStable = (levels: ReadonlyArray<string>) =>
    levels.filter((name) => Array.isReadonlyArrayNonEmpty(Record.keys(stableExtras(name))));

  /** Merge a view's selection parts in order, failing on a key two parts share. */
  const merge = (
    view: string,
    parts: ReadonlyArray<{ readonly source: string; readonly selection: Selection }>,
  ) => {
    const sources = MutableHashMap.empty<string, string>();
    Array.forEach(parts, ({ source, selection }) => {
      Array.forEach(Record.keys(selection), (key) => {
        const earlier = MutableHashMap.get(sources, key);
        if (Option.isSome(earlier)) {
          fail(
            `${view} selects "${key}" from both ${earlier.value} and ${source}; rename one, or project it under another key`,
          );
        }
        MutableHashMap.set(sources, key, source);
      });
    });
    return Record.fromEntries(parts.flatMap(({ selection }) => Record.toEntries(selection)));
  };
  const levelParts = (levels: ReadonlyArray<string>) =>
    levels.flatMap((name) => [
      { source: `levels.${name}.stableColumns`, selection: stableExtras(name) },
      { source: `level "${name}"`, selection: versionColumns(name) },
    ]);

  /** `NOT EXISTS` a root version of node `id` newer than `version`: keeps head rows only. */
  const noNewer = (
    queryBuilders: View.QueryBuilders,
    driver: Table.AnyTable,
    id: AnyExpr,
    version: AnyExpr,
  ) => {
    const newer = Table.alias(rootVersion, "newer");
    return notExists(
      // SAFETY: the views are built from the runtime tree, so their queries are untyped (`Query`).
      (queryBuilders.select({ one: sql`1` }) as Query)
        .from(newer)
        .correlate(driver)
        .where(and(eq(columnOf(newer, "id"), id), gt(columnOf(newer, "version"), version))),
    );
  };

  /** Whether one of `levels` declares the `createdAt` a view of them shows. */
  const declaresCreatedAt = (levels: ReadonlyArray<string>): boolean =>
    levelParts(levels).some(({ selection }) => Record.has(selection, "createdAt"));
  const timestampsOf = (levels: ReadonlyArray<string>, versionZero: Table.AnyTable) => ({
    timestamp: columnOf(rootVersion, "timestamp"),
    ...(!declaresCreatedAt(levels) && { createdAt: columnOf(versionZero, "timestamp") }),
  });

  /**
   * One leaf's view query, driven by its version table (the head) or by a
   * pointer's effective fact.
   */
  const leafQuery = (
    queryBuilders: View.QueryBuilders,
    view: string,
    leaf: string,
    options: {
      readonly keyed?: Table.AnyTable;
      readonly pointer?: { readonly name: string; readonly log: Table.AnyTable };
    } = {},
  ): Query => {
    const path = pathOf(leaf);
    const versionZero = Table.alias(rootVersion, "version_zero");
    const pointer = options.pointer;
    // A pointer arm drives from the effective fact: per node the latest
    // recorded (`seq`) whose `at` has arrived. A fact naming no version joins
    // no root row, so it hides the node.
    const fact: Option.Option<Table.AnyTable> = Option.map(
      Option.fromUndefinedOr(pointer),
      ({ log }) =>
        // SAFETY: the views are built from the runtime tree, so their queries are untyped
        // (`Query`).
        (
          queryBuilders.selectDistinctOn([columnOf(log, "id")], {
            id: columnOf(log, "id"),
            version: columnOf(log, "version"),
            at: columnOf(log, "at"),
          }) as Query
        )
          .from(log)
          .where(lte(columnOf(log, "at"), sql`now()`))
          .orderBy(columnOf(log, "id"), desc(columnOf(log, "seq")))
          .as("pointer"),
    );
    const driver = Option.getOrElse(fact, () => levelTables(leaf).version);
    const id = columnOf(driver, "id");
    const version = columnOf(driver, "version");
    const at = atKey(id, version);
    // A pointer arm reads `action` off the node's real head row, so a
    // tombstone hides the node at every pointed version.
    const headRow = pointer ? Table.alias(rootVersion, "head_row") : undefined;
    const keyedColumns = options.keyed ? columnsBut(options.keyed, ["id", "version"]) : {};
    const selection = merge(view, [
      {
        source: "the chain's head",
        selection: {
          id: columnOf(rootVersion, "id"),
          version: columnOf(rootVersion, "version"),
          action: columnOf(headRow ?? rootVersion, "action"),
        },
      },
      { source: "root.identityColumns", selection: identityExtras },
      ...levelParts(path),
      { source: "the keyed table", selection: keyedColumns },
      { source: "the chain's timestamps", selection: timestampsOf(path, versionZero) },
      {
        source: "the pointer",
        selection: Option.getOrElse(
          Option.zipWith(Option.fromUndefinedOr(pointer), fact, ({ name }, table) => ({
            [`${name}At`]: columnOf(table, "at"),
          })),
          () => ({}),
        ),
      },
    ]);
    const joined = Option.isSome(fact) ? path : path.filter((name) => name !== leaf);
    // SAFETY: the views are built from the runtime tree, so their queries are untyped (`Query`).
    let query: Query = (queryBuilders.select(selection) as Query)
      .from(driver)
      .innerJoin(rootVersion, at(rootVersion))
      .innerJoin(identity, onId(id)(identity));
    Array.forEach(joined, (name) => {
      query = query.innerJoin(levelTables(name).version, at(levelTables(name).version));
    });
    Array.forEach(withStable(path), (name) => {
      query = query.innerJoin(levelTables(name).stable, onId(id)(levelTables(name).stable));
    });
    Array.forEach(factTables(path), (factTable) => {
      query = query.leftJoin(factTable, at(factTable));
    });
    if (options.keyed) query = query.leftJoin(options.keyed, at(options.keyed));
    if (headRow) query = query.innerJoin(headRow, onId(id)(headRow));
    query = query.innerJoin(
      versionZero,
      and(eq(id, columnOf(versionZero, "id")), eq(columnOf(versionZero, "version"), 0n)),
    );
    return query.where(
      headRow
        ? noNewer(queryBuilders, headRow, columnOf(headRow, "id"), columnOf(headRow, "version"))
        : noNewer(queryBuilders, driver, id, version),
    );
  };

  const leaves = Record.fromEntries(
    tree.leaves.map((leaf) => [
      leaf,
      makeView(`${leaf}_view`, (queryBuilders) =>
        leafQuery(queryBuilders, `view "${leaf}_view"`, leaf),
      ),
    ]),
  );

  const keyedOf = (leaf: string) => {
    const spec = Option.getOrUndefined(tree.level(leaf).keyed);
    if (spec === undefined) return undefined;
    const table =
      treeTables.keyed[leaf] ??
      fail(`leaf "${leaf}" has no keyed table; were the tables built from this tree?`);
    return { name: spec.name, table };
  };

  const keyed = Record.fromEntries(
    tree.leaves.flatMap((leaf) => {
      const spec = keyedOf(leaf);
      if (spec === undefined) return [];
      const name = `${leaf}_${spec.name}_view`;
      return [
        [
          leaf,
          makeView(name, (queryBuilders) =>
            leafQuery(queryBuilders, `view "${name}"`, leaf, { keyed: spec.table }),
          ),
        ],
      ];
    }),
  );

  // SAFETY: `config.pointers` maps each pointer name to the leaves it reads.
  const pointerEntries = (config.pointers ?? {}) as Readonly<
    globalThis.Record<string, ReadonlyArray<string>>
  >;
  const pointers = Record.fromEntries(
    Record.toEntries(pointerEntries).map(([pointer, pointed]) => {
      const log =
        treeTables.pointers[pointer] ??
        fail(
          `pointers names "${pointer}", which has no log; name it in VersionTree.tables' root.pointers`,
        );
      Array.forEach(pointed, (leaf) => {
        // SAFETY: the tree's leaves are level names, which are strings.
        if (!(tree.leaves as ReadonlyArray<string>).includes(leaf)) {
          fail(`pointers.${pointer} names "${leaf}", which is not a leaf of this tree`);
        }
      });
      const of = { name: pointer, log };
      return [
        pointer,
        {
          leaves: Record.fromEntries(
            pointed.map((leaf) => {
              const name = `${leaf}_${pointer}_view`;
              return [
                leaf,
                makeView(name, (queryBuilders) =>
                  leafQuery(queryBuilders, `view "${name}"`, leaf, { pointer: of }),
                ),
              ];
            }),
          ),
          keyed: Record.fromEntries(
            pointed.flatMap((leaf) => {
              const spec = keyedOf(leaf);
              if (spec === undefined) return [];
              const name = `${leaf}_${spec.name}_${pointer}_view`;
              return [
                [
                  leaf,
                  makeView(name, (queryBuilders) =>
                    leafQuery(queryBuilders, `view "${name}"`, leaf, {
                      keyed: spec.table,
                      pointer: of,
                    }),
                  ),
                ],
              ];
            }),
          ),
        },
      ];
    }),
  );

  // SAFETY: `config.branches` maps each branch name to its options.
  const branchEntries = (config.branches ?? {}) as Readonly<
    globalThis.Record<string, true | BranchConfig<Selection>>
  >;
  const branches = Record.fromEntries(
    Record.toEntries(branchEntries).map(([name, entry]) => {
      const level = tree.levels.find((candidate) => candidate.name === name);
      if (level === undefined || level.isLeaf) {
        fail(
          level === undefined
            ? `branches names "${name}", which is not a level of this tree`
            : `branches names "${name}", a leaf: its leaf view already takes "${name}_view"`,
        );
      }
      return [name, branchView(name, entry === true ? {} : entry)];
    }),
  );

  function branchView(name: string, entry: BranchConfig<Selection>) {
    const view = `view "${name}_view"`;
    const branch = tree.level(name);
    const leavesBelow = branch.subtreeLeaves;
    const spine = pathOf(name);
    const below = (leaf: string) => pathOf(leaf).filter((level) => !spine.includes(level));
    const lower = tree.levels
      .map((level) => level.name)
      .filter((level) => leavesBelow.some((leaf) => below(leaf).includes(level)));
    const type = columnOf(identity, "type");
    const pathColumns = (leaf: string): Selection =>
      Record.fromEntries(
        pathOf(leaf).flatMap((level) => [
          ...Record.toEntries(stableExtras(level)),
          ...Record.toEntries(versionColumns(level)),
        ]),
      );
    const projections = leavesBelow.map((leaf) => entry.project?.(leaf, pathColumns(leaf)) ?? {});
    const keys = Record.keys(projections[0] ?? {});
    projections.forEach((projected, index) => {
      const these = Record.keys(projected);
      if (these.join(",") !== keys.join(",")) {
        fail(
          `branch "${name}"'s project returns (${these.join(", ")}) for "${leavesBelow[index]}" but (${keys.join(", ")}) for "${leavesBelow[0]}"`,
        );
      }
    });
    const projection: Selection = Record.fromEntries(
      keys.map((key) => {
        const values = projections.flatMap((projected) => {
          const value = projected[key];
          return value === undefined ? [] : [value];
        });
        const first = Array.getUnsafe(values, 0);
        if (values.every((value) => value === first)) return [key, first];
        const arms = values.map(
          (value, index) =>
            sql`WHEN ${sql.raw(`'${Array.getUnsafe(leavesBelow, index).replaceAll("'", "''")}'`)} THEN ${value}`,
        );
        return [key, sql`CASE ${type} ${sql.join(arms, " ")} END`.as(first.schema)];
      }),
    );
    // The tables below the branch that `project` reads, by name.
    const read = HashSet.fromIterable(
      Record.values(projection).flatMap((value) => [...tablesOf(value.node)]),
    );
    return makeView(`${name}_view`, (queryBuilders) => {
      const versionZero = Table.alias(rootVersion, "version_zero");
      const driver = levelTables(name).version;
      const id = columnOf(driver, "id");
      const version = columnOf(driver, "version");
      const at = atKey(id, version);
      const selection = merge(view, [
        {
          source: "the chain's head",
          selection: {
            id: columnOf(rootVersion, "id"),
            version: columnOf(rootVersion, "version"),
            action: columnOf(rootVersion, "action"),
            type,
          },
        },
        { source: "root.identityColumns", selection: identityExtras },
        ...levelParts(spine),
        { source: "the chain's timestamps", selection: timestampsOf(spine, versionZero) },
        { source: "project", selection: projection },
      ]);
      // SAFETY: the views are built from the runtime tree, so their queries are untyped (`Query`).
      let query: Query = (queryBuilders.select(selection) as Query)
        .from(driver)
        .innerJoin(rootVersion, at(rootVersion))
        .innerJoin(identity, onId(id)(identity))
        .innerJoin(
          versionZero,
          and(eq(id, columnOf(versionZero, "id")), eq(columnOf(versionZero, "version"), 0n)),
        );
      Array.forEach(branch.ancestors, (level) => {
        query = query.innerJoin(levelTables(level).version, at(levelTables(level).version));
      });
      Array.forEach(withStable(spine), (level) => {
        query = query.innerJoin(levelTables(level).stable, onId(id)(levelTables(level).stable));
      });
      Array.forEach(factTables(spine), (fact) => {
        query = query.leftJoin(fact, at(fact));
      });
      // LEFT: a table below the branch only when `project` reads it.
      Array.forEach(factTables(lower), (fact) => {
        if (HashSet.has(read, Table.getName(fact))) query = query.leftJoin(fact, at(fact));
      });
      Array.forEach(lower, (level) => {
        const { version: lowerVersion } = levelTables(level);
        if (HashSet.has(read, Table.getName(lowerVersion)))
          query = query.leftJoin(lowerVersion, at(lowerVersion));
      });
      Array.forEach(withStable(lower), (level) => {
        const { stable } = levelTables(level);
        if (HashSet.has(read, Table.getName(stable)))
          query = query.leftJoin(stable, onId(id)(stable));
      });
      // Fail closed: for the leaf `type` names, every level below the branch
      // on its path has a row at the head (each probe a per-row subplan:
      // `OFFSET 0` keeps the planner from hashing it over the whole table).
      const probe = (table: Table.AnyTable, on: AnyExpr) =>
        exists(
          // SAFETY: the views are built from the runtime tree, so their queries are untyped
          // (`Query`).
          (queryBuilders.select({ one: sql`1` }) as Query)
            .from(table)
            .correlate(driver)
            .where(on)
            .offset(0),
        );
      const arms = leavesBelow.map((leaf) => {
        const present = [
          ...below(leaf).map((level) =>
            probe(levelTables(level).version, at(levelTables(level).version)),
          ),
          ...withStable(below(leaf)).map((level) =>
            probe(levelTables(level).stable, onId(id)(levelTables(level).stable)),
          ),
        ];
        // SAFETY: `present` holds one probe per level below the leaf, and a leaf has at least its
        // own level.
        return sql`WHEN ${sql.raw(`'${leaf.replaceAll("'", "''")}'`)} THEN ${and(...(present as [any, ...Array<any>]))}`;
      });
      const failClosed: Expr<boolean, string> =
        sql`CASE ${type} ${sql.join(arms, " ")} ELSE false END`.as(Schema.Boolean);
      return query.where(and(noNewer(queryBuilders, driver, id, version), failClosed));
    });
  }

  const derivedNames = Array.fromIterable(MutableHashMap.values(made));
  Array.forEach(Record.keys(names), (key) => {
    if (!Array.contains(derivedNames, key))
      fail(`names: "${key}" is not a view of the tree; its views are ${derivedNames.join(", ")}`);
  });

  // SAFETY: each record was built from the tree's leaves, keys, pointers and branches, as `Views`
  // names them.
  return { leaves, keyed, pointers, branches } as Views<S, T, B, PV, N>;
};

// ---------------------------------------------------------------------------
// Declaring them
// ---------------------------------------------------------------------------

/**
 * A tree's tables, their indexes and its views as one `Database.group`, to
 * declare beside the rest of a database.
 */
export const group = (
  treeTables: AnyTables,
  derived?: {
    readonly leaves: Readonly<globalThis.Record<string, Database.Declarable>>;
    readonly keyed: Readonly<globalThis.Record<string, Database.Declarable>>;
    readonly pointers: Readonly<
      globalThis.Record<
        string,
        {
          readonly leaves: Readonly<globalThis.Record<string, Database.Declarable>>;
          readonly keyed: Readonly<globalThis.Record<string, Database.Declarable>>;
        }
      >
    >;
    readonly branches: Readonly<globalThis.Record<string, Database.Declarable>>;
  },
): Database.Group => {
  const items: globalThis.Array<object> = [
    treeTables.root.identity,
    treeTables.root.version,
    ...Record.values(treeTables.levels).flatMap(({ stable, version }) => [stable, version]),
    ...Record.values(treeTables.facts).flatMap((level) => Record.values(level)),
    ...Record.values(treeTables.keyed),
    ...Record.values(treeTables.pointers),
    ...treeTables.indexes,
  ];
  if (derived) {
    items.push(
      ...Record.values(derived.leaves),
      ...Record.values(derived.keyed),
      ...Record.values(derived.pointers).flatMap((value) => [
        ...Record.values(value.leaves),
        ...Record.values(value.keyed),
      ]),
      ...Record.values(derived.branches),
    );
  }
  // SAFETY: every item is a table or view the tree derived, so a database item.
  return Database.group(...(items as globalThis.Array<Database.Item>));
};
