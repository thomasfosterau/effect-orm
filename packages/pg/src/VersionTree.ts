/**
 * Versioned content trees: a hierarchy of levels (markers and leaves), each
 * stored as a stable identity row plus an append-only version table, joined
 * up an `(id, version)` foreign-key chain, with fail-closed current-version
 * views over it. `VersionChain` writes and reads the chain.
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
 * its path (the `(id, type)` keys cascade); `VersionChain` has no `refine`
 * operation yet. Not yet here: a level with several parents.
 */
import * as Option from "effect/Option";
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
  type NonNull,
} from "@thomasfosterau/effect-orm/Expr";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import type * as SchemaObject from "@thomasfosterau/effect-orm/SchemaObject";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as View from "@thomasfosterau/effect-orm/View";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
import * as Column from "./Column.ts";
import type { PgSchema } from "./PgSchema.ts";
import * as PgTable from "./Table.ts";
import * as Arr from "effect/Array";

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

const fail = (message: string): never => {
  throw new VersionTreeError({ message });
};

// ---------------------------------------------------------------------------
// Declaration
// ---------------------------------------------------------------------------

/** Column builders keyed by field, as a table declaration takes them. */
export type Columns = Readonly<Record<string, AnyColumnBuilder>>;

/**
 * A leaf's keyed level: columns held once per `(id, version, key)` rather
 * than once per version, such as translated columns keyed by locale.
 */
export interface KeyedSpec {
  /** The key column's name and the table's suffix (`locale`). */
  readonly name: string;
  /** The keyed columns. */
  readonly columns: Columns;
}

/** One level of a tree. */
export interface LevelSpec<Parent extends string = string> {
  /** The parent level. Absent: a branch root. */
  readonly parent?: Parent;
  /** Columns of this level's version table, in every view below it. */
  readonly columns?: Columns;
  /**
   * Present (even `{}`): the level is a leaf, a `type` a node can have, and
   * these are its own columns. Absent: a marker, grouping leaves below it.
   */
  readonly leaf?: Columns;
  /** A leaf's keyed level. */
  readonly keyed?: KeyedSpec;
  /**
   * `"fact-scoped"`: the level's own columns (`columns` and `leaf`) each live
   * in a fact table of their own, keyed `(id, version)`, and its version
   * table is a spine. A version with no row in a fact table reads `NULL`
   * there, so every fact column reads as nullable.
   */
  readonly kind?: "fact-scoped";
}

/** A declaration whose every `parent` names another of its levels. */
export type Spec<S> = {
  readonly [K in keyof S]: LevelSpec<Exclude<keyof S & string, K>>;
};

/** The leaf levels of a declaration: the values of `type`. */
export type LeafName<S> = {
  readonly [K in keyof S]: S[K] extends { readonly leaf: object } ? K : never;
}[keyof S] &
  string;

/** The marker (non-leaf) levels of a declaration. */
export type MarkerName<S> = Exclude<keyof S & string, LeafName<S>>;

/** Level `K`'s path from its branch root down to itself. */
export type PathOf<S, K> = K extends keyof S
  ? S[K] extends { readonly parent: infer P extends keyof S }
    ? [...PathOf<S, P>, K]
    : [K]
  : [];

/** One level, as `define` derives it. */
export interface Level {
  readonly name: string;
  /** The parent, if any. */
  readonly parent: string | undefined;
  /** Every ancestor, branch root first. */
  readonly ancestors: ReadonlyArray<string>;
  /** Whether the level is a leaf (it may still have children). */
  readonly isLeaf: boolean;
  /** The leaves of the level's subtree, itself included when it is one: what its `type` CHECK admits. */
  readonly subtreeLeaves: ReadonlyArray<string>;
  /** The level's columns, then its leaf columns. */
  readonly columns: Columns;
  /** A keyed leaf's key name and columns. */
  readonly keyed: KeyedSpec | undefined;
  /** Whether the level keeps its own columns in fact tables. */
  readonly factScoped: boolean;
}

/** A checked tree. */
export interface Tree<S> {
  /** The declaration as written. */
  readonly spec: S;
  /** Every level, in declaration order. */
  readonly levels: ReadonlyArray<Level>;
  /** The leaf names, in declaration order. */
  readonly leaves: ReadonlyArray<LeafName<S>>;
  /** A level by name; throws `VersionTreeError` for a name that is not one. */
  readonly level: (name: string) => Level;
}

/** Field keys and column names the chain's own columns take. */
const RESERVED = ["id", "version", "action", "type"];

const columnName = (key: string, builder: AnyColumnBuilder): string => builder.config.name ?? key;

const isArrayIndex = (name: string): boolean => /^(?:0|[1-9]\d*)$/.test(name);

/**
 * Check a tree and derive its levels. Throws `VersionTreeError` for an empty
 * tree, a level name that is empty or an array index, a parent that is no
 * level or forms a cycle, a marker with no leaf below it, a keyed level on a
 * marker or with no columns, a column taking a reserved name (`id`,
 * `version`, `action`, `type`), or two columns on one path from a branch root
 * to a leaf sharing a field key or a column name.
 */
export const define = <const S extends Spec<S>>(spec: S): Tree<S> => {
  const entries = spec as Readonly<Record<string, LevelSpec>>;
  const names = Object.keys(entries);
  if (Arr.isReadonlyArrayEmpty(names)) fail("a tree needs at least one level");
  for (const name of names) {
    if (name === "" || isArrayIndex(name)) {
      fail(`level name "${name}" is not allowed: an empty name or an array index loses its order`);
    }
    const parent = entries[name]!.parent;
    if (parent !== undefined && !Object.hasOwn(entries, parent)) {
      fail(`level "${name}" names parent "${parent}", which is not a level of this tree`);
    }
  }
  const ancestorsOf = (name: string): ReadonlyArray<string> => {
    const trail: Array<string> = [];
    let parent = entries[name]!.parent;
    while (parent !== undefined) {
      if (parent === name || trail.includes(parent)) {
        fail(`the parents of "${name}" form a cycle: ${[name, ...trail, parent].join(" → ")}`);
      }
      trail.unshift(parent);
      parent = entries[parent]!.parent;
    }
    return trail;
  };
  const ancestors = new Map(names.map((name) => [name, ancestorsOf(name)]));
  const leaves = names.filter((name) => entries[name]!.leaf !== undefined);
  const subtreeLeavesOf = (name: string) =>
    leaves.filter((leaf) => leaf === name || ancestors.get(leaf)!.includes(name));

  const levels = names.map((name): Level => {
    const entry = entries[name]!;
    const isLeaf = entry.leaf !== undefined;
    const subtreeLeaves = subtreeLeavesOf(name);
    if (!isLeaf && Arr.isReadonlyArrayEmpty(subtreeLeaves)) {
      fail(`marker level "${name}" has no leaf below it, so its type CHECK would admit nothing`);
    }
    if (entry.keyed !== undefined) {
      if (!isLeaf) fail(`marker level "${name}" declares a keyed level; only a leaf can`);
      if (entry.keyed.name === "") fail(`leaf "${name}" declares a keyed level with no name`);
      if (Arr.isReadonlyArrayEmpty(Object.keys(entry.keyed.columns))) {
        fail(`leaf "${name}"'s keyed level "${entry.keyed.name}" declares no columns`);
      }
    }
    const factScoped = entry.kind === "fact-scoped";
    if (factScoped && Arr.isReadonlyArrayEmpty(Object.keys({ ...entry.columns, ...entry.leaf }))) {
      fail(`fact-scoped level "${name}" declares no columns to keep in fact tables`);
    }
    return {
      name,
      parent: entry.parent,
      ancestors: ancestors.get(name)!,
      isLeaf,
      subtreeLeaves,
      columns: { ...entry.columns, ...entry.leaf },
      keyed: entry.keyed,
      factScoped,
    };
  });
  const byName = new Map(levels.map((level) => [level.name, level]));

  // Every view joins a leaf's whole path, so a field key or column name may
  // appear once per path; siblings may reuse one.
  interface PathColumn {
    readonly level: string;
    readonly key: string;
    readonly column: string;
  }
  const own = (level: Level): ReadonlyArray<PathColumn> => {
    const entry = entries[level.name]!;
    const of = (columns: Columns | undefined) =>
      Object.entries(columns ?? {}).map(([key, builder]) => ({
        level: level.name,
        key,
        column: columnName(key, builder),
      }));
    const keyed = entry.keyed;
    return [
      ...of(entry.columns),
      ...of(entry.leaf),
      ...(keyed
        ? [{ level: level.name, key: keyed.name, column: keyed.name }, ...of(keyed.columns)]
        : []),
    ];
  };
  for (const level of levels) {
    for (const { key, column } of own(level)) {
      if (RESERVED.includes(key) || RESERVED.includes(column)) {
        fail(
          `level "${level.name}" declares "${key}" (column "${column}"), but ${RESERVED.join(", ")} are the chain's own`,
        );
      }
    }
  }
  for (const leaf of leaves) {
    const path = [...ancestors.get(leaf)!, leaf].flatMap((name) => own(byName.get(name)!));
    path.forEach((later, i) => {
      const earlier = path
        .slice(0, i)
        .find((e) => e.key === later.key || e.column === later.column);
      if (earlier) {
        fail(
          `"${later.key}" (column "${later.column}") on level "${later.level}" collides with "${earlier.key}" (column "${earlier.column}") on level "${earlier.level}"; both reach leaf "${leaf}"`,
        );
      }
    });
  }

  return {
    spec,
    levels,
    leaves: leaves as ReadonlyArray<string> as unknown as ReadonlyArray<LeafName<S>>,
    level: (name) => byName.get(name) ?? fail(`"${name}" is not a level of this tree`),
  };
};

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
const seqColumn = () => Column.bigint().autoIncrement();
const pointerVersionColumn = () => Column.bigint().nullable();

/** What a version records: the node's creation, an edit, or its tombstone. */
export type VersionAction = "create" | "update" | "delete";

/** The values of `VersionAction`, in CHECK order. */
export const VERSION_ACTIONS = [
  "create",
  "update",
  "delete",
] as const satisfies ReadonlyArray<VersionAction>;

type Simplify<A> = { [K in keyof A]: A[K] } & {};

/** A Postgres table named `N` of the column builders `B`. */
export type TableOf<N extends string, B> = PgTable.Of<Table.Table<N, Table.BindColumns<N, B>>>;

/** The root identity table's columns: `id`, the leaf `type`, then the extras. */
export type IdentityColumns<IE> = {
  readonly id: ReturnType<typeof idKey>;
  readonly type: ReturnType<typeof typeColumn>;
} & IE;

/** The root version table's columns: the `(id, version)` key, `action`, `timestamp`, the actor, then the extras. */
export type RootVersionColumns<VE> = {
  readonly id: ReturnType<typeof idColumn>;
  readonly version: ReturnType<typeof versionColumn>;
  readonly action: ReturnType<typeof actionColumn>;
  readonly timestamp: ReturnType<typeof timestampColumn>;
  readonly actor: ReturnType<typeof actorColumn>;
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
export interface PointerColumns {
  /** The log's order. */
  readonly seq: ReturnType<typeof seqColumn>;
  readonly id: ReturnType<typeof idColumn>;
  /** The version the pointer names from `at` on; `NULL` clears it. */
  readonly version: ReturnType<typeof pointerVersionColumn>;
  /** When the fact takes effect. */
  readonly at: ReturnType<typeof timestampColumn>;
  readonly actor: ReturnType<typeof actorColumn>;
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
> {
  /** The identity table's name; `node` when absent. */
  readonly identity?: I;
  /** The root version table's name; `${identity}_version` when absent. */
  readonly version?: V;
  /** Extra identity columns (a `slug`). */
  readonly identityColumns?: IE;
  /** Identity-table constraints, after `UNIQUE (id, type)`. */
  readonly identityConstraints?: (table: any) => ReadonlyArray<Constraint.AnyConstraint>;
  /** Extra root version columns, written per version (who proposed it). */
  readonly versionColumns?: VE;
  /** The actor column's name; `actor` when absent. */
  readonly actorColumn?: string;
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
> {
  /** The schema every table is created in; `public` when absent. */
  readonly schema?: PgSchema;
  readonly root?: RootConfig<IE, VE, P, I, V>;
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
> {
  readonly root: {
    readonly identity: TableOf<I, IdentityColumns<IE>>;
    readonly version: TableOf<V, RootVersionColumns<VE>>;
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
  readonly pointers: { readonly [N in P]: TableOf<`${N}_pointer`, PointerColumns> };
  /** The pointer logs' `(id, seq)` indexes. */
  readonly indexes: ReadonlyArray<SchemaObject.SchemaObject>;
}

/** The shape of `tables`' output that `views` and `VersionChain` read. */
export interface AnyTables {
  readonly root: { readonly identity: Table.AnyTable; readonly version: Table.AnyTable };
  readonly levels: Readonly<
    Record<string, { readonly stable: Table.AnyTable; readonly version: Table.AnyTable }>
  >;
  readonly facts: Readonly<Record<string, Readonly<Record<string, Table.AnyTable>>>>;
  readonly keyed: Readonly<Record<string, Table.AnyTable>>;
  readonly pointers: Readonly<Record<string, Table.AnyTable>>;
  readonly indexes: ReadonlyArray<SchemaObject.SchemaObject>;
}

/** A table's column `key`; throws `VersionTreeError` for a table not built by `tables`. */
export const columnOf = (table: Table.AnyTable, key: string): Table.AnyColumn =>
  Table.getColumns(table)[key] ??
  fail(
    `table "${Table.getName(table)}" has no "${key}" column; was it built by VersionTree.tables?`,
  );

const rejectShared = (
  target: string,
  existing: { readonly source: string; readonly keys: ReadonlyArray<string> },
  injected: { readonly source: string; readonly columns: Columns | undefined },
): void => {
  for (const key of Object.keys(injected.columns ?? {})) {
    if (existing.keys.includes(key)) {
      fail(
        `${target} gets "${key}" from both ${existing.source} and ${injected.source}; rename the ${injected.source} key`,
      );
    }
  }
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
export const tables = <
  S,
  const H extends { readonly [K in keyof S]?: LevelHooks } = {},
  const IE extends Columns = {},
  const VE extends Columns = {},
  const P extends string = never,
  const I extends string = "node",
  const V extends string = `${I}_version`,
>(
  tree: Tree<S>,
  config: TablesConfig<H, IE, VE, P, I, V> = {},
): Tables<S, H, IE, VE, P, I, V> => {
  // Untyped here: every table is built from the runtime tree, and named by
  // `Tables` on the way out.
  const make = (config.schema ? config.schema.table : PgTable.make) as unknown as (
    name: string,
    columns: Columns,
    constraints: (table: any) => ReadonlyArray<Constraint.AnyConstraint>,
  ) => Table.AnyTable;
  const root = config.root ?? {};
  const identityName = root.identity ?? "node";
  const versionName = root.version ?? `${identityName}_version`;
  const actorName = root.actorColumn ?? "actor";
  const hooks = (config.levels ?? {}) as Readonly<Record<string, LevelHooks | undefined>>;

  rejectShared(
    `table "${identityName}"`,
    { source: "the identity table's own columns", keys: ["id", "type"] },
    { source: "root.identityColumns", columns: root.identityColumns },
  );
  rejectShared(
    `table "${versionName}"`,
    {
      source: "the root version table's own columns",
      keys: ["id", "version", "action", "timestamp", "actor"],
    },
    { source: "root.versionColumns", columns: root.versionColumns },
  );

  const identity: Table.AnyTable = make(
    identityName,
    { id: idKey().defaultSql("gen_random_uuid()"), type: typeColumn(), ...root.identityColumns },
    (t: any) => [
      Constraint.unique(`${identityName}_id_type_unique`).on(t.id, t.type),
      ...(root.identityConstraints?.(t) ?? []),
    ],
  );
  const identityId = columnOf(identity, "id");
  const version: Table.AnyTable = make(
    versionName,
    {
      id: idColumn().references(() => identityId as any, { onDelete: "cascade" }),
      version: versionColumn(),
      action: actionColumn(),
      timestamp: timestampColumn(),
      actor: actorColumn().named(actorName),
      ...root.versionColumns,
    },
    (t: any) => [
      Constraint.primaryKey({ name: `${versionName}_pkey`, columns: [t.id, t.version] }),
      Constraint.check(`${versionName}_action_valid`, inList(t.action, VERSION_ACTIONS)),
    ],
  );

  interface Built {
    readonly stable: Table.AnyTable;
    readonly version: Table.AnyTable;
  }
  const built = new Map<string, Built>();
  // Parents first, so a level's parent tables exist when it is built.
  const ordered = [...tree.levels].sort((a, b) => a.ancestors.length - b.ancestors.length);
  for (const level of ordered) {
    const parent =
      level.parent === undefined
        ? { name: identityName, stable: identity, version }
        : { name: level.parent, ...built.get(level.parent)! };
    const hook = hooks[level.name] ?? {};
    const own = level.columns;
    const versionOwn = level.factScoped ? {} : own;
    rejectShared(
      `table "${level.name}_version"`,
      { source: `level "${level.name}"'s columns`, keys: ["id", "version", ...Object.keys(own)] },
      { source: `levels.${level.name}.columns`, columns: hook.columns },
    );
    rejectShared(
      `table "${level.name}"`,
      { source: "the stable table's own columns", keys: ["id", "type"] },
      { source: `levels.${level.name}.stableColumns`, columns: hook.stableColumns },
    );
    // Both tables reach every view through the level, under their keys.
    rejectShared(
      `level "${level.name}"`,
      {
        source: `level "${level.name}"'s version columns`,
        keys: ["version", ...Object.keys(own), ...Object.keys(hook.columns ?? {})],
      },
      { source: `levels.${level.name}.stableColumns`, columns: hook.stableColumns },
    );
    const parentId = columnOf(parent.stable, "id");
    const parentType = columnOf(parent.stable, "type");
    const stable: Table.AnyTable = make(
      level.name,
      {
        id: idKey().references(() => parentId as any, { onDelete: "cascade" }),
        type: typeColumn(),
        ...hook.stableColumns,
      },
      (t: any) => [
        Constraint.unique(`${level.name}_id_type_unique`).on(t.id, t.type),
        Constraint.foreignKey({
          name: `${level.name}_id_type_fk`,
          columns: [t.id, t.type],
          foreignColumns: [parentId, parentType] as any,
          ...([...level.ancestors, level.name].some((name) => hooks[name]?.refinable === true)
            ? { onUpdate: "cascade" as const }
            : {}),
        }),
        Constraint.check(`${level.name}_type_valid`, inList(t.type, level.subtreeLeaves)),
        ...(hook.stableConstraints?.(t) ?? []),
      ],
    );
    const stableId = columnOf(stable, "id");
    const parentVersion = parent.version;
    const levelVersion: Table.AnyTable = make(
      `${level.name}_version`,
      {
        id: idColumn().references(() => stableId as any, {
          onDelete: "cascade",
          onUpdate: "cascade",
        }),
        version: versionColumn(),
        ...versionOwn,
        ...hook.columns,
      },
      (t: any) => [
        Constraint.primaryKey({ name: `${level.name}_version_pkey`, columns: [t.id, t.version] }),
        // Cascade, as the stable `id` key does: deleting a node deletes its
        // root version rows, which this key would otherwise refuse.
        Constraint.foreignKey({
          name: `${level.name}_version_${Table.getName(parentVersion)}_fk`,
          columns: [t.id, t.version],
          foreignColumns: [
            columnOf(parentVersion, "id"),
            columnOf(parentVersion, "version"),
          ] as any,
          onDelete: "cascade",
        }),
        ...(hook.constraints?.(t) ?? []),
      ],
    );
    built.set(level.name, { stable, version: levelVersion });
  }

  const facts: Record<string, Record<string, Table.AnyTable>> = {};
  for (const level of tree.levels) {
    facts[level.name] = {};
    if (!level.factScoped) continue;
    const levelVersion = built.get(level.name)!.version;
    for (const [key, builder] of Object.entries(level.columns)) {
      const name = `${level.name}_${columnName(key, builder)}`;
      facts[level.name]![key] = make(
        name,
        { id: idColumn(), version: versionColumn(), [key]: builder },
        (t: any) => [
          Constraint.primaryKey({ name: `${name}_pkey`, columns: [t.id, t.version] }),
          Constraint.foreignKey({
            name: `${name}_${Table.getName(levelVersion)}_fk`,
            columns: [t.id, t.version],
            foreignColumns: [
              columnOf(levelVersion, "id"),
              columnOf(levelVersion, "version"),
            ] as any,
            onDelete: "cascade",
          }),
        ],
      );
    }
  }

  const keyed: Record<string, Table.AnyTable> = {};
  for (const level of tree.levels) {
    if (level.keyed === undefined) continue;
    const leafVersion = built.get(level.name)!.version;
    const name = `${level.name}_${level.keyed.name}`;
    const key = level.keyed.name;
    keyed[level.name] = make(
      name,
      {
        id: idColumn(),
        version: versionColumn(),
        [key]: typeColumn(),
        ...level.keyed.columns,
      },
      (t: any) => [
        Constraint.primaryKey({ name: `${name}_pkey`, columns: [t.id, t.version, t[key]] }),
        Constraint.foreignKey({
          name: `${name}_${Table.getName(leafVersion)}_fk`,
          columns: [t.id, t.version],
          foreignColumns: [columnOf(leafVersion, "id"), columnOf(leafVersion, "version")] as any,
          onDelete: "cascade",
        }),
      ],
    );
  }

  const pointers: Record<string, Table.AnyTable> = {};
  const indexes: Array<SchemaObject.SchemaObject> = [];
  for (const pointer of root.pointers ?? []) {
    const name = `${pointer}_pointer`;
    const log: Table.AnyTable = make(
      name,
      {
        seq: seqColumn(),
        id: idColumn().references(() => identityId as any, { onDelete: "cascade" }),
        version: pointerVersionColumn(),
        at: timestampColumn(),
        actor: actorColumn().named(actorName),
        recordedAt: timestampColumn().named("recorded_at"),
      },
      (t: any) => [
        Constraint.foreignKey({
          name: `${name}_${versionName}_fk`,
          columns: [t.id, t.version],
          foreignColumns: [columnOf(version, "id"), columnOf(version, "version")] as any,
          onDelete: "cascade",
        }),
      ],
    );
    pointers[pointer] = log;
    indexes.push(
      Index.make(`${name}_id_seq_idx`, log, [columnOf(log, "id"), columnOf(log, "seq")]),
    );
  }

  const all = [
    identity,
    version,
    ...[...built.values()].flatMap(({ stable, version }) => [stable, version]),
    ...Object.values(facts).flatMap((level) => Object.values(level)),
    ...Object.values(keyed),
    ...Object.values(pointers),
  ];
  const seen = new Set<string>();
  for (const table of all) {
    const name = Table.getName(table);
    if (seen.has(name)) {
      fail(`two of the tree's tables are named "${name}"; rename a level, key or pointer`);
    }
    seen.add(name);
  }

  return {
    root: { identity, version },
    levels: Object.fromEntries(tree.levels.map((level) => [level.name, built.get(level.name)!])),
    facts,
    keyed,
    pointers,
    indexes,
  } as unknown as Tables<S, H, IE, VE, P, I, V>;
};

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

type ColumnsOf<T> = T extends Table.AnyTable ? Table.Select<T> : never;
type Row<T, Drop extends string> = Omit<ColumnsOf<T>, Drop>;
type TablesOfLevel<T extends AnyTables, L> = L extends keyof T["levels"] ? T["levels"][L] : never;

type FactsOfLevel<T extends AnyTables, L> = L extends keyof T["facts"] ? T["facts"][L] : {};

/** A fact-scoped level's facts in a row: each an `Option`, as a version may lack its row. */
export type FactRow<T extends AnyTables, L> = {
  readonly [F in keyof FactsOfLevel<T, L> & string]: Option.Option<
    NonNull<
      F extends keyof ColumnsOf<FactsOfLevel<T, L>[F]> ? ColumnsOf<FactsOfLevel<T, L>[F]>[F] : never
    >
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
  /** When version 0 was written. */
  readonly createdAt: DateTime.Utc;
}

type IdentityRow<T extends AnyTables> = Row<T["root"]["identity"], "id" | "type">;

/** A leaf view's row: the head, the identity extras, every level on the path, the timestamps. */
export type LeafRow<S, T extends AnyTables, K> = Simplify<
  HeadRow & IdentityRow<T> & PathRow<T, PathOf<S, K>> & TimestampsRow
>;

type KeyedRow<T extends AnyTables, K> = K extends keyof T["keyed"]
  ? {
      readonly [C in keyof Row<T["keyed"][K], "id" | "version">]: Option.Option<
        NonNull<Row<T["keyed"][K], "id" | "version">[C]>
      >;
    }
  : {};

type PointerRow<N> = { readonly [Q in `${N & string}At`]: DateTime.Utc };

type ProjectedRow<P> =
  P extends Readonly<Record<string, AnyExpr>> ? { readonly [C in keyof P]: ExprType<P[C]> } : {};

/** A branch view's row: the head, the leaf `type`, the identity extras, the branch's path, the timestamps, then `project`'s columns. */
export type BranchRow<S, T extends AnyTables, K, P> = Simplify<
  HeadRow & { readonly type: string } & IdentityRow<T> &
    PathRow<T, PathOf<S, K>> &
    TimestampsRow &
    ProjectedRow<P>
>;

/** One branch view's options. */
export interface BranchConfig<P> {
  /**
   * Columns per leaf (a search vector), from the leaf's name and every column
   * on its path. Return the same keys for every leaf: each becomes a `CASE`
   * on the row's `type`, decoded as the first leaf's.
   */
  readonly project?: (leaf: string, columns: Readonly<Record<string, AnyExpr>>) => P;
}

/** What `views` takes. */
export interface ViewsConfig<B, PV> {
  /** The schema every view is created in; `public` when absent. */
  readonly schema?: PgSchema;
  /** Per pointer, the leaves that get a view at the version it names. */
  readonly pointers?: PV;
  /** The markers that get a branch view, each `true` or its options. */
  readonly branches?: { readonly [K in keyof B]: true | BranchConfig<B[K]> };
}

type PointerLeaves<PV, N> = N extends keyof PV
  ? PV[N] extends ReadonlyArray<infer L extends string>
    ? L
    : never
  : never;

/** Everything `views` derives. */
export interface Views<S, T extends AnyTables, B = {}, PV = {}> {
  /** Every leaf's current version (`${leaf}_view`). */
  readonly leaves: { readonly [K in LeafName<S>]: View.View<`${K}_view`, LeafRow<S, T, K>> };
  /**
   * Every keyed leaf's current version, one row per key it carries
   * (`${leaf}_${key}_view`), and one row with a `NULL` key when it carries none.
   */
  readonly keyed: {
    readonly [K in LeafName<S> & keyof T["keyed"]]: View.View<
      `${K}_${KeyedName<S, K>}_view`,
      Simplify<LeafRow<S, T, K> & KeyedRow<T, K>>
    >;
  };
  /**
   * Per pointer, its leaves at the version it names (`${leaf}_${pointer}_view`
   * and, keyed, `${leaf}_${key}_${pointer}_view`), with when the fact took
   * effect (`${pointer}At`) and the head's `action`, so a tombstone shows.
   */
  readonly pointers: {
    readonly [N in keyof PV & string]: {
      readonly leaves: {
        readonly [K in PointerLeaves<PV, N> & LeafName<S>]: View.View<
          `${K}_${N}_view`,
          Simplify<LeafRow<S, T, K> & PointerRow<N>>
        >;
      };
      readonly keyed: {
        readonly [K in PointerLeaves<PV, N> & LeafName<S> & keyof T["keyed"]]: View.View<
          `${K}_${KeyedName<S, K>}_${N}_view`,
          Simplify<LeafRow<S, T, K> & KeyedRow<T, K> & PointerRow<N>>
        >;
      };
    };
  };
  /** Every requested marker's branch view (`${marker}_view`): one row per node of its leaves. */
  readonly branches: {
    readonly [K in keyof B & MarkerName<S>]: View.View<`${K}_view`, BranchRow<S, T, K, B[K]>>;
  };
}

type Selection = Record<string, AnyExpr>;

/** An open select of a view definition: the builder is untyped here. */
type Query = any;

/**
 * Derive a tree's views. Each leaf view drives from the leaf's version
 * table and keeps a row only where no newer root version of the node exists
 * (an anti-join on the root's primary key, so a filter or `LIMIT` applies
 * before any aggregate); it joins the root version row, the identity row, the
 * birth row (for `createdAt`) and every other level on the path at the same
 * `(id, version)`, so a head missing a level's row yields no row. A tombstone
 * yields its row with `action = 'delete'`.
 *
 * A branch view drives from the marker's version table, LEFT JOINs only the
 * tables below the marker that `project` reads, and keeps a row only when
 * every level on the path to the leaf its `type` names has a row at the head.
 *
 * Throws `VersionTreeError` for a `branches` entry that is not a marker, a
 * `pointers` entry that names no pointer log or no leaf, a `project` whose
 * keys differ between leaves, or a column key two of a view's sources share.
 */
export const views = <
  S,
  T extends AnyTables,
  const B extends { readonly [K in keyof B]: K extends MarkerName<S> ? unknown : never } = {},
  const PV extends {
    readonly [N in keyof PV]: N extends keyof T["pointers"] ? ReadonlyArray<LeafName<S>> : never;
  } = {},
>(
  tree: Tree<S>,
  tables: T,
  config: ViewsConfig<B, PV> = {},
): Views<S, T, B, PV> => {
  const makeView = (name: string, define: (q: View.QueryBuilders) => Query) =>
    config.schema ? config.schema.view(name, define) : View.make(name, define);
  const identity = tables.root.identity;
  const rootVersion = tables.root.version;
  const levelTables = (name: string) =>
    tables.levels[name] ?? fail(`level "${name}" has no tables; were they built from this tree?`);
  const pathOf = (name: string) => [...tree.level(name).ancestors, name];
  const columnsBut = (table: Table.AnyTable, drop: ReadonlyArray<string>): Selection =>
    Object.fromEntries(
      Object.entries(Table.getColumns(table)).filter(([key]) => !drop.includes(key)),
    );
  const identityExtras = columnsBut(identity, ["id", "type"]);
  const stableExtras = (name: string) => columnsBut(levelTables(name).stable, ["id", "type"]);
  const factsOf = (name: string): Readonly<Record<string, Table.AnyTable>> =>
    tables.facts[name] ?? {};
  /** A level's version columns, then its facts (LEFT JOINed: `NULL` where a version has no row). */
  const versionColumns = (name: string): Selection => ({
    ...columnsBut(levelTables(name).version, ["id", "version"]),
    ...Object.fromEntries(
      Object.entries(factsOf(name)).map(([key, fact]) => [key, columnOf(fact, key)]),
    ),
  });
  const factTables = (levels: ReadonlyArray<string>) =>
    levels.flatMap((name) => Object.values(factsOf(name)));
  const withStable = (levels: ReadonlyArray<string>) =>
    levels.filter((name) => Arr.isReadonlyArrayNonEmpty(Object.keys(stableExtras(name))));

  /** Merge a view's selection parts in order, failing on a key two parts share. */
  const merge = (
    view: string,
    parts: ReadonlyArray<{ readonly source: string; readonly selection: Selection }>,
  ): Selection => {
    const sources = new Map<string, string>();
    const merged: Record<string, AnyExpr> = {};
    for (const { source, selection } of parts) {
      for (const [key, value] of Object.entries(selection)) {
        const earlier = sources.get(key);
        if (earlier !== undefined) {
          fail(
            `${view} selects "${key}" from both ${earlier} and ${source}; rename one, or project it under another key`,
          );
        }
        sources.set(key, source);
        merged[key] = value;
      }
    }
    return merged;
  };
  const levelParts = (levels: ReadonlyArray<string>) =>
    levels.flatMap((name) => [
      { source: `levels.${name}.stableColumns`, selection: stableExtras(name) },
      { source: `level "${name}"`, selection: versionColumns(name) },
    ]);

  const atKey = (id: AnyExpr, version: AnyExpr) => (table: Table.AnyTable) =>
    and(eq(id, columnOf(table, "id")), eq(version, columnOf(table, "version")));
  const onId = (id: AnyExpr) => (table: Table.AnyTable) => eq(id, columnOf(table, "id"));

  /** `NOT EXISTS` a root version of node `id` newer than `version`: keeps head rows only. */
  const noNewer = (
    q: View.QueryBuilders,
    driver: Table.AnyTable,
    id: AnyExpr,
    version: AnyExpr,
  ) => {
    const newer = Table.alias(rootVersion, "newer");
    return notExists(
      (q.select({ one: sql`1` }) as Query)
        .from(newer)
        .correlate(driver)
        .where(and(eq(columnOf(newer, "id"), id), gt(columnOf(newer, "version"), version))),
    );
  };

  const timestampsOf = (versionZero: Table.AnyTable): Selection => ({
    timestamp: columnOf(rootVersion, "timestamp"),
    createdAt: columnOf(versionZero, "timestamp"),
  });

  /**
   * One leaf's view query, driven by its version table (the head) or by a
   * pointer's effective fact.
   */
  const leafQuery = (
    q: View.QueryBuilders,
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
    const fact: Table.AnyTable | undefined = pointer
      ? (
          q.selectDistinctOn([columnOf(pointer.log, "id")], {
            id: columnOf(pointer.log, "id"),
            version: columnOf(pointer.log, "version"),
            at: columnOf(pointer.log, "at"),
          }) as Query
        )
          .from(pointer.log)
          .where(lte(columnOf(pointer.log, "at"), sql`now()`))
          .orderBy(columnOf(pointer.log, "id"), desc(columnOf(pointer.log, "seq")))
          .as("pointer")
      : undefined;
    const driver = fact ?? levelTables(leaf).version;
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
      { source: "the chain's timestamps", selection: timestampsOf(versionZero) },
      {
        source: "the pointer",
        selection: pointer ? { [`${pointer.name}At`]: columnOf(fact!, "at") } : {},
      },
    ]);
    const joined = fact ? path : path.filter((name) => name !== leaf);
    let query: Query = (q.select(selection) as Query)
      .from(driver)
      .innerJoin(rootVersion, at(rootVersion))
      .innerJoin(identity, onId(id)(identity));
    for (const name of joined) {
      query = query.innerJoin(levelTables(name).version, at(levelTables(name).version));
    }
    for (const name of withStable(path)) {
      query = query.innerJoin(levelTables(name).stable, onId(id)(levelTables(name).stable));
    }
    for (const fact of factTables(path)) query = query.leftJoin(fact, at(fact));
    if (options.keyed) query = query.leftJoin(options.keyed, at(options.keyed));
    if (headRow) query = query.innerJoin(headRow, onId(id)(headRow));
    query = query.innerJoin(
      versionZero,
      and(eq(id, columnOf(versionZero, "id")), eq(columnOf(versionZero, "version"), 0n)),
    );
    return query.where(
      headRow
        ? noNewer(q, headRow, columnOf(headRow, "id"), columnOf(headRow, "version"))
        : noNewer(q, driver, id, version),
    );
  };

  const leaves = Object.fromEntries(
    tree.leaves.map((leaf) => [
      leaf,
      makeView(`${leaf}_view`, (q) => leafQuery(q, `view "${leaf}_view"`, leaf)),
    ]),
  );

  const keyedOf = (leaf: string) => {
    const spec = tree.level(leaf).keyed;
    if (spec === undefined) return undefined;
    const table =
      tables.keyed[leaf] ??
      fail(`leaf "${leaf}" has no keyed table; were the tables built from this tree?`);
    return { name: spec.name, table };
  };

  const keyed = Object.fromEntries(
    tree.leaves.flatMap((leaf) => {
      const spec = keyedOf(leaf);
      if (spec === undefined) return [];
      const name = `${leaf}_${spec.name}_view`;
      return [
        [leaf, makeView(name, (q) => leafQuery(q, `view "${name}"`, leaf, { keyed: spec.table }))],
      ];
    }),
  );

  const pointerEntries = (config.pointers ?? {}) as Readonly<Record<string, ReadonlyArray<string>>>;
  const pointers = Object.fromEntries(
    Object.entries(pointerEntries).map(([pointer, names]) => {
      const log =
        tables.pointers[pointer] ??
        fail(
          `pointers names "${pointer}", which has no log; name it in VersionTree.tables' root.pointers`,
        );
      for (const leaf of names) {
        if (!(tree.leaves as ReadonlyArray<string>).includes(leaf)) {
          fail(`pointers.${pointer} names "${leaf}", which is not a leaf of this tree`);
        }
      }
      const of = { name: pointer, log };
      return [
        pointer,
        {
          leaves: Object.fromEntries(
            names.map((leaf) => {
              const name = `${leaf}_${pointer}_view`;
              return [
                leaf,
                makeView(name, (q) => leafQuery(q, `view "${name}"`, leaf, { pointer: of })),
              ];
            }),
          ),
          keyed: Object.fromEntries(
            names.flatMap((leaf) => {
              const spec = keyedOf(leaf);
              if (spec === undefined) return [];
              const name = `${leaf}_${spec.name}_${pointer}_view`;
              return [
                [
                  leaf,
                  makeView(name, (q) =>
                    leafQuery(q, `view "${name}"`, leaf, { keyed: spec.table, pointer: of }),
                  ),
                ],
              ];
            }),
          ),
        },
      ];
    }),
  );

  const branchEntries = (config.branches ?? {}) as Readonly<
    Record<string, true | BranchConfig<Selection>>
  >;
  const branches = Object.fromEntries(
    Object.entries(branchEntries).map(([name, entry]) => {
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
      Object.fromEntries(
        pathOf(leaf).flatMap((level) => [
          ...Object.entries(stableExtras(level)),
          ...Object.entries(versionColumns(level)),
        ]),
      );
    const projections = leavesBelow.map((leaf) => entry.project?.(leaf, pathColumns(leaf)) ?? {});
    const keys = Object.keys(projections[0] ?? {});
    projections.forEach((projected, i) => {
      const these = Object.keys(projected);
      if (these.join(",") !== keys.join(",")) {
        fail(
          `branch "${name}"'s project returns (${these.join(", ")}) for "${leavesBelow[i]}" but (${keys.join(", ")}) for "${leavesBelow[0]}"`,
        );
      }
    });
    const projection: Selection = Object.fromEntries(
      keys.map((key) => {
        const values = projections.map((projected) => projected[key]!);
        const first = values[0]!;
        if (values.every((value) => value === first)) return [key, first];
        const arms = values.map(
          (value, i) =>
            sql`WHEN ${sql.raw(`'${leavesBelow[i]!.replaceAll("'", "''")}'`)} THEN ${value}`,
        );
        return [key, sql`CASE ${type} ${sql.join(arms, " ")} END`.as(first.schema)];
      }),
    );
    // The tables below the branch that `project` reads, by name.
    const read = new Set(Object.values(projection).flatMap((value) => [...tablesOf(value.node)]));
    return makeView(`${name}_view`, (q) => {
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
        { source: "the chain's timestamps", selection: timestampsOf(versionZero) },
        { source: "project", selection: projection },
      ]);
      let query: Query = (q.select(selection) as Query)
        .from(driver)
        .innerJoin(rootVersion, at(rootVersion))
        .innerJoin(identity, onId(id)(identity))
        .innerJoin(
          versionZero,
          and(eq(id, columnOf(versionZero, "id")), eq(columnOf(versionZero, "version"), 0n)),
        );
      for (const level of branch.ancestors) {
        query = query.innerJoin(levelTables(level).version, at(levelTables(level).version));
      }
      for (const level of withStable(spine)) {
        query = query.innerJoin(levelTables(level).stable, onId(id)(levelTables(level).stable));
      }
      for (const fact of factTables(spine)) query = query.leftJoin(fact, at(fact));
      // LEFT: a table below the branch only when `project` reads it.
      for (const fact of factTables(lower)) {
        if (read.has(Table.getName(fact))) query = query.leftJoin(fact, at(fact));
      }
      for (const level of lower) {
        const { version: lowerVersion } = levelTables(level);
        if (read.has(Table.getName(lowerVersion)))
          query = query.leftJoin(lowerVersion, at(lowerVersion));
      }
      for (const level of withStable(lower)) {
        const { stable } = levelTables(level);
        if (read.has(Table.getName(stable))) query = query.leftJoin(stable, onId(id)(stable));
      }
      // Fail closed: for the leaf `type` names, every level below the branch
      // on its path has a row at the head (each probe a per-row subplan:
      // `OFFSET 0` keeps the planner from hashing it over the whole table).
      const probe = (table: Table.AnyTable, on: AnyExpr) =>
        exists(
          (q.select({ one: sql`1` }) as Query).from(table).correlate(driver).where(on).offset(0),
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
        return sql`WHEN ${sql.raw(`'${leaf.replaceAll("'", "''")}'`)} THEN ${and(...(present as [any, ...Array<any>]))}`;
      });
      const failClosed: Expr<boolean, string> =
        sql`CASE ${type} ${sql.join(arms, " ")} ELSE false END`.as(Schema.Boolean);
      return query.where(and(noNewer(q, driver, id, version), failClosed));
    });
  }

  return { leaves, keyed, pointers, branches } as unknown as Views<S, T, B, PV>;
};

// ---------------------------------------------------------------------------
// Declaring them
// ---------------------------------------------------------------------------

/**
 * A tree's tables, their indexes and its views as one `Database.group`, to
 * declare beside the rest of a database.
 */
export const group = (
  tables: AnyTables,
  derived?: {
    readonly leaves: Readonly<Record<string, object>>;
    readonly keyed: Readonly<Record<string, object>>;
    readonly pointers: Readonly<
      Record<
        string,
        {
          readonly leaves: Readonly<Record<string, object>>;
          readonly keyed: Readonly<Record<string, object>>;
        }
      >
    >;
    readonly branches: Readonly<Record<string, object>>;
  },
): Database.Group => {
  const items: Array<object> = [
    tables.root.identity,
    tables.root.version,
    ...Object.values(tables.levels).flatMap(({ stable, version }) => [stable, version]),
    ...Object.values(tables.facts).flatMap((level) => Object.values(level)),
    ...Object.values(tables.keyed),
    ...Object.values(tables.pointers),
    ...tables.indexes,
  ];
  if (derived) {
    items.push(
      ...Object.values(derived.leaves),
      ...Object.values(derived.keyed),
      ...Object.values(derived.pointers).flatMap((p) => [
        ...Object.values(p.leaves),
        ...Object.values(p.keyed),
      ]),
      ...Object.values(derived.branches),
    );
  }
  return Database.group(...(items as Array<Database.Item>));
};
