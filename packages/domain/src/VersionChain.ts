/**
 * The write and read discipline of a `VersionTree`: per leaf, create a node,
 * append versions (edits, tombstones, restores), move its pointers, and read
 * any version back, over the tables `VersionTree.tables` derives.
 *
 *     class Db extends Client.Service<Db>()("app/Db", [app]) {}
 *     const chain = VersionChain.make({ tree, tables, client: Db })
 *
 *     const { id } = yield* chain.book.create({ state: { title: "Dune", pages: 412 }, actor: Option.some("ada") })
 *     yield* chain.book.update({ id, patch: { pages: 896 }, actor: Option.some("ada"), expectedVersion: 0n })
 *     const v0 = yield* chain.book.getVersion(id, 0n)
 *
 * The chain is append-only: every write appends version `head + 1` at every
 * level of the leaf's path, never an update in place, and `create` is never
 * an upsert. Each write runs in a transaction of the client (a savepoint
 * inside the caller's), so a write that fails leaves nothing behind and the
 * caller's transaction usable. Two writers racing for the same version get
 * one success and one `VersionConflict`.
 *
 * State is keyed by field across the leaf's whole path: a patch sets a field
 * with a value, clears a nullable one with `Option.none()`, and carries it
 * forward when absent. A fact-scoped level's field is written as a row of its
 * fact table only when it holds a value, so `Option.none()` there writes no row.
 */
import type * as Client from "@thomasfosterau/effect-orm/Client";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import type { WriteError } from "@thomasfosterau/effect-orm/Connection";
import * as DatabaseError from "@thomasfosterau/effect-orm/DatabaseError";
import {
  and,
  asc,
  desc,
  eq,
  lt,
  lte,
  max,
  scalar,
  type NonNull,
} from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import type * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { cast } from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import type { KeyedRows, Row } from "./internal/binding.ts";
import {
  type AnyTables,
  columnOf,
  type LeafName,
  type PathOf,
  type Tree,
  type VersionAction,
  VersionTreeError,
} from "./VersionTree.ts";
import * as Array from "effect/Array";
import * as Record from "effect/Record";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** No live node of this leaf has the id: unknown, another leaf's, or (for an edit) tombstoned. */
export class NodeNotFound extends Schema.TaggedError<NodeNotFound>("effect-orm/NodeNotFound")(
  "NodeNotFound",
  { type: Schema.String, id: Schema.String },
) {}

/** The node has no such version of this leaf. */
export class VersionNotFound extends Schema.TaggedError<VersionNotFound>(
  "effect-orm/VersionNotFound",
)("VersionNotFound", { type: Schema.String, id: Schema.String, version: Schema.BigInt }) {}

/** A create named an id a node already has. */
export class NodeAlreadyExists extends Schema.TaggedError<NodeAlreadyExists>(
  "effect-orm/NodeAlreadyExists",
)("NodeAlreadyExists", { type: Schema.String, id: Schema.String }) {}

/** Another writer appended this version first. */
export class VersionConflict extends Schema.TaggedError<VersionConflict>(
  "effect-orm/VersionConflict",
)("VersionConflict", { id: Schema.String, version: Schema.BigInt }) {}

/** The head is not the version the caller last read (`expectedVersion`). */
export class StaleVersion extends Schema.TaggedError<StaleVersion>("effect-orm/StaleVersion")(
  "StaleVersion",
  { type: Schema.String, id: Schema.String, expected: Schema.BigInt, current: Schema.BigInt },
) {}

/** A defect: the node's head version is missing a level's row. */
export class BrokenChain extends Schema.TaggedError<BrokenChain>("effect-orm/BrokenChain")(
  "BrokenChain",
  { type: Schema.String, id: Schema.String, version: Schema.BigInt },
) {}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The most entries `history` returns, and its default. */
export const MAX_HISTORY_LIMIT = 1000;

/** One version's root entry. */
export interface Entry {
  readonly version: bigint;
  readonly action: VersionAction;
  readonly timestamp: DateTime.Utc;
}

/** One version's root entry with who wrote it and the root version table's extras. */
export interface LogEntry<VS> extends Entry {
  readonly actor: Option.Option<string>;
  readonly root: VS;
}

/** A page of a chain's log, newest first. */
export interface LogWindow {
  /** Only versions below this one: the last version of the previous page. */
  readonly before?: bigint;
  /** The most entries to return. */
  readonly limit: number;
}

/** One version, reconstructed: its entry, every level's columns, and the keyed level. */
export interface Snapshot<StateT, Keyed> extends Entry {
  readonly state: StateT;
  /** Each key the version carries, and its columns; `{}` for none. */
  readonly keyed: Keyed;
}

type Simplify<A> = { [K in keyof A]: A[K] } & {};
type Member<A, K> = K extends keyof A ? A[K] : never;
type Level<T extends AnyTables, L, P extends "stable" | "version"> = Member<
  Member<T["levels"], L>,
  P
>;
type Select<Tb> = Tb extends Table.AnyTable ? Table.Select<Tb> : {};
type Insert<Tb> = Tb extends Table.AnyTable ? Table.Insert<Tb> : {};

type Facts<T extends AnyTables, L> = L extends keyof T["facts"] ? T["facts"][L] : {};
type FactValue<Tb, F> = F extends keyof Select<Tb> ? Select<Tb>[F] : never;
/** A fact-scoped level's facts: each an `Option`, none where a version has no row. */
type FactState<T extends AnyTables, L> = {
  readonly [F in keyof Facts<T, L> & string]: Option.Option<NonNull<FactValue<Facts<T, L>[F], F>>>;
};
type FactCreate<T extends AnyTables, L> = {
  readonly [F in keyof Facts<T, L> & string]?: Table.WriteValue<
    Option.Option<NonNull<FactValue<Facts<T, L>[F], F>>>
  >;
};

type PathState<T extends AnyTables, P> = P extends readonly [infer L, ...infer Rest]
  ? Omit<Select<Level<T, L, "version">>, "id" | "version"> & FactState<T, L> & PathState<T, Rest>
  : {};
type PathCreate<T extends AnyTables, P> = P extends readonly [infer L, ...infer Rest]
  ? Omit<Insert<Level<T, L, "version">>, "id" | "version"> & FactCreate<T, L> & PathCreate<T, Rest>
  : {};
type PathStable<T extends AnyTables, P> = P extends readonly [infer L, ...infer Rest]
  ? Omit<Insert<Level<T, L, "stable">>, "id" | "type"> & PathStable<T, Rest>
  : {};

/** Leaf `K`'s state at one version: every column on its path, keyed by field. */
export type State<S, T extends AnyTables, K> = Simplify<PathState<T, PathOf<S, K>>>;

/** Leaf `K`'s state at version 0: its required columns, the rest optional. */
export type CreateState<S, T extends AnyTables, K> = Simplify<PathCreate<T, PathOf<S, K>>>;

/** A patch over leaf `K`'s state: a value sets, `Option.none()` clears, absent carries forward. */
export type Patch<S, T extends AnyTables, K> = {
  readonly [F in keyof State<S, T, K>]?: Table.WriteValue<State<S, T, K>[F]>;
};

/** The stable columns of every level on leaf `K`'s path, written once at create. */
export type StableExtras<S, T extends AnyTables, K> = Simplify<PathStable<T, PathOf<S, K>>>;

type KeyName<S, K> =
  Member<Member<S, K>, "keyed"> extends { readonly name: infer N extends string } ? N : never;

type PathStableState<T extends AnyTables, P> = P extends readonly [infer L, ...infer Rest]
  ? Omit<Select<Level<T, L, "stable">>, "id" | "type"> & PathStableState<T, Rest>
  : {};

/** The stable columns of every level on leaf `K`'s path, as they are read back. */
export type StableState<S, T extends AnyTables, K> = Simplify<PathStableState<T, PathOf<S, K>>>;

/** One key's columns in leaf `K`'s keyed level; `never` without one. */
export type KeyedState<S, T extends AnyTables, K> = K extends keyof T["keyed"]
  ? Simplify<Omit<Select<T["keyed"][K]>, "id" | "version" | KeyName<S, K>>>
  : never;

/** Leaf `K`'s keyed level at one version: each key it carries. */
export type KeyedLevel<S, T extends AnyTables, K> = {
  readonly [key: string]: KeyedState<S, T, K>;
};

/** Leaf `K`'s keyed level at version 0: each key's required columns, the rest optional. */
export type KeyedCreate<S, T extends AnyTables, K> = K extends keyof T["keyed"]
  ? {
      readonly [key: string]: Simplify<
        Omit<Insert<T["keyed"][K]>, "id" | "version" | KeyName<S, K>>
      >;
    }
  : never;

/**
 * A per-key patch: `Option.some(patch)` updates a key (from nothing for a new
 * key), `Option.none()` drops it, absent carries it.
 */
export type KeyedPatch<S, T extends AnyTables, K> = {
  readonly [key: string]: Option.Option<{
    readonly [F in keyof KeyedState<S, T, K>]?: Table.WriteValue<KeyedState<S, T, K>[F]>;
  }>;
};

/** The identity table's extras, written at create. */
export type IdentityExtras<T extends AnyTables> = Omit<
  Insert<T["root"]["identity"]>,
  "id" | "type"
>;

/** The root version table's extras, written per version. */
export type VersionExtras<T extends AnyTables> = Omit<
  Insert<T["root"]["version"]>,
  "id" | "version" | "action" | "timestamp" | "actor"
>;

/** The root version table's extras, as they are read back. */
export type VersionExtrasState<T extends AnyTables> = Omit<
  Select<T["root"]["version"]>,
  "id" | "version" | "action" | "timestamp" | "actor"
>;

/** Who wrote a version: required, so every caller says (`Option.none()` for no session). */
export interface Actor<VE> {
  readonly actor: Option.Option<string>;
  /** The root version table's extras for this version. */
  readonly root?: VE;
  /** When the version was written; the database's clock when absent. */
  readonly at?: DateTime.Utc;
}

/** An optimistic-concurrency precondition. */
export interface Precondition {
  /** Present: the write fails `StaleVersion` unless the head is exactly this. */
  readonly expectedVersion?: bigint;
}

export interface CreateInput<StateT, IE, VE, KL, ST> extends Actor<VE> {
  /** The node's id; minted (`gen_random_uuid()`) when absent. */
  readonly id?: string;
  readonly state: StateT;
  /** The keyed level at version 0; none when absent. */
  readonly keyed?: KL;
  /** The identity table's extras. */
  readonly identity?: IE;
  /** The stable columns of every level on the path. */
  readonly stable?: ST;
}

export interface UpdateInput<PatchT, VE, KP> extends Actor<VE>, Precondition {
  readonly id: string;
  readonly patch: PatchT;
  /** A per-key patch; absent, every key carries forward. */
  readonly keyed?: KP;
}

export interface SaveInput<PatchT, VE, KL, ST> extends Actor<VE>, Precondition {
  readonly id: string;
  /**
   * What the version is: `delete` leaves the node tombstoned, `update` (the
   * default) live, whichever it was before.
   */
  readonly action?: "update" | "delete";
  /** Over the head's state. A node refined by this write needs every required column of the levels it gains. */
  readonly patch: PatchT;
  /** The whole keyed level: a key it leaves out is dropped. Absent, every key carries forward. */
  readonly keyed?: KL;
  /** The stable columns of the levels a refined node gains; ignored for the levels it already has. */
  readonly stable?: ST;
}

export interface WriteOptions<VE> extends Actor<VE>, Precondition {}

export interface PointerInput<P extends string> extends Precondition {
  readonly pointer: P;
  readonly id: string;
  /** The version the pointer names from `at` on; `Option.none()` clears it. */
  readonly version: Option.Option<bigint>;
  /** When the fact takes effect; now when absent. */
  readonly at?: DateTime.Utc;
  readonly actor: Option.Option<string>;
}

/** What a write returns: the node and the version it landed at. */
export interface Write {
  readonly id: string;
  readonly version: bigint;
}

/** The query failures a chain operation can have. */
export type ChainError = WriteError | SqlError;

/** One leaf's operations. `I` is the client service's identifier. */
export interface LeafChain<
  StateT,
  CreateStateT,
  PatchT,
  IE,
  VE,
  KL,
  KP,
  ST,
  P extends string,
  I,
  KC = KL,
  VS = VE,
  SS = ST,
> {
  /**
   * Insert the node, every level's stable row and version 0 (`create`).
   * Fails `NodeAlreadyExists` for an id a node already has.
   */
  readonly create: (
    input: CreateInput<CreateStateT, IE, VE, KC, ST>,
  ) => Effect.Effect<Write, ChainError | NodeAlreadyExists | VersionConflict, I>;
  /**
   * Append an `update` carrying the patch over the head. Fails `NodeNotFound`
   * for an unknown or tombstoned node and `StaleVersion` when
   * `expectedVersion` is not the head.
   */
  readonly update: (
    input: UpdateInput<PatchT, VE, KP>,
  ) => Effect.Effect<Write, ChainError | NodeNotFound | StaleVersion | VersionConflict, I>;
  /** `update`, over a tombstone too: the explicit way back. */
  readonly restore: (
    input: UpdateInput<PatchT, VE, KP>,
  ) => Effect.Effect<Write, ChainError | NodeNotFound | StaleVersion | VersionConflict, I>;
  /**
   * Append a `delete` carrying every column forward. On a tombstone it
   * returns that one with `alreadyDeleted: true` and writes nothing.
   */
  readonly delete: (
    id: string,
    options: WriteOptions<VE>,
  ) => Effect.Effect<
    Write & { readonly alreadyDeleted: boolean },
    ChainError | NodeNotFound | StaleVersion | VersionConflict,
    I
  >;
  /**
   * Append an `update` carrying the whole state at `version`, over a
   * tombstone too. Fails `VersionNotFound`, writing nothing, when the node
   * has no such version.
   */
  readonly restoreVersion: (
    id: string,
    version: bigint,
    options: WriteOptions<VE>,
  ) => Effect.Effect<Write, ChainError | VersionNotFound | StaleVersion | VersionConflict, I>;
  /**
   * Append a version over the head, tombstoned or not, with the `action`
   * given. A node of a leaf above this one is refined to it in the same
   * write: its type moves down, its earlier versions stay as they were, and
   * `versionAt` still reads them. That needs every level it already has to be
   * `refinable` (`VersionTree.tables`). Fails `NodeNotFound` for a node that
   * is neither of this leaf nor of one above it.
   */
  readonly save: (
    input: SaveInput<PatchT, VE, KC, ST>,
  ) => Effect.Effect<Write, ChainError | NodeNotFound | StaleVersion | VersionConflict, I>;
  /** The stable columns, `Option.none()` for an id that is no node of this leaf. */
  readonly stable: (id: string) => Effect.Effect<Option.Option<SS>, ChainError, I>;
  /**
   * The chain, newest first, with who wrote each version and the root
   * version table's extras; empty for an id with no versions of this leaf.
   */
  readonly log: (
    id: string,
    window: LogWindow,
  ) => Effect.Effect<ReadonlyArray<LogEntry<VS>>, ChainError, I>;
  /**
   * A version as the leaf the node was of then: one written before the node
   * was refined to this leaf reads as the leaf above that it had. None when
   * the node has no such version, or a level's row is missing.
   */
  readonly versionAt: (
    id: string,
    version: bigint,
  ) => Effect.Effect<
    Option.Option<Snapshot<Partial<StateT>, KL> & { readonly type: string }>,
    ChainError,
    I
  >;
  /** The head entry, `Option.none()` for an id with no versions of this leaf. */
  readonly head: (id: string) => Effect.Effect<Option.Option<Entry>, ChainError, I>;
  /** The head version, reconstructed and read in one statement. */
  readonly load: (id: string) => Effect.Effect<Option.Option<Snapshot<StateT, KL>>, ChainError, I>;
  /** A version, reconstructed. Fails `VersionNotFound`. */
  readonly getVersion: (
    id: string,
    version: bigint,
  ) => Effect.Effect<Snapshot<StateT, KL>, ChainError | VersionNotFound, I>;
  /** The chain, oldest first, at most `limit` entries (`MAX_HISTORY_LIMIT`). Fails `NodeNotFound`. */
  readonly history: (
    id: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<Entry>, ChainError | NodeNotFound, I>;
  /**
   * Append a fact to a pointer's log: from `at` the pointer names `version`
   * (or nothing). Never appends a version. Fails `NodeNotFound`,
   * `VersionNotFound` for a version the node does not have, and `StaleVersion`.
   */
  readonly setPointer: (
    input: PointerInput<P>,
  ) => Effect.Effect<
    { readonly id: string; readonly seq: bigint },
    ChainError | NodeNotFound | VersionNotFound | StaleVersion,
    I
  >;
}

/** Every leaf's `LeafChain`, by leaf name. */
export type VersionChain<S, T extends AnyTables, I> = {
  readonly [K in LeafName<S>]: LeafChain<
    State<S, T, K>,
    CreateState<S, T, K>,
    Patch<S, T, K>,
    IdentityExtras<T>,
    VersionExtras<T>,
    KeyedLevel<S, T, K>,
    KeyedPatch<S, T, K>,
    StableExtras<S, T, K>,
    keyof T["pointers"] & string,
    I,
    KeyedCreate<S, T, K>,
    VersionExtrasState<T>,
    StableState<S, T, K>
  >;
};

/** The client operations the chain uses: any `Client` over a database declaring the tree's tables. */
export type ChainClient = Pick<
  Client.AnyDatabaseClient,
  "select" | "insert" | "update" | "deleteFrom" | "transaction"
>;

// ---------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------

/**
 * PostgreSQL's `uuid` input grammar. An id it rejects names no node: sending
 * it would fail the statement, and abort the caller's transaction.
 */
const UUID = /^(?:\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\}|[0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/i;

/** Whether `id` can name a node at all. */
export const isNodeId = (id: string): boolean => UUID.test(id);

const present = (patch: Row): Row =>
  Record.fromEntries(Record.toEntries(patch).filter(([, value]) => value !== undefined));

const keysOf = (table: Table.AnyTable, drop: ReadonlyArray<string>) =>
  Record.keys(Table.getColumns(table)).filter((key) => !drop.includes(key));

// Generated columns are read back but never written: Postgres refuses a
// non-DEFAULT value for one.
const writableKeysOf = (table: Table.AnyTable, drop: ReadonlyArray<string>) =>
  Record.toEntries(Table.getColumns(table))
    .filter(([key, column]) => !drop.includes(key) && column.config.generated === undefined)
    .map(([key]) => key);

const applyKeyed = (
  level: KeyedRows,
  changes: Readonly<globalThis.Record<string, Option.Option<Row>>> = {},
) => ({
  ...Record.filter(level, (_, key) => !Record.has(changes, key)),
  ...Record.getSomes(
    Record.map(changes, (change, key) =>
      Option.map(change, (row) => ({ ...level[key], ...present(row) })),
    ),
  ),
});

const isUniqueOn =
  (name: string) =>
  (cause: unknown): boolean =>
    cause instanceof DatabaseError.UniqueViolation && Option.contains(cause.constraint, name);

/**
 * Bind the chain to a tree's tables and the application's client service.
 * Every operation is traced as `${leaf}.<operation>` and requires the
 * client. Throws `VersionTreeError` when the tables were not built from the
 * tree.
 */
export const make = <S, T extends AnyTables, I>(config: {
  readonly tree: Tree<S>;
  readonly tables: T;
  readonly client: Context.Key<I, ChainClient>;
}): VersionChain<S, T, I> => {
  const { tree, tables } = config;
  // Untyped here: the chain is assembled from the runtime tree, and named by
  // `VersionChain` on the way out.
  // SAFETY: `config.client` is a client service over the tree's tables, whose requirement is `I`;
  // its members are reached untyped here.
  const client = config.client as Effect.Effect<any, never, I>;
  const identity = tables.root.identity;
  const rootVersion = tables.root.version;
  const root = {
    id: columnOf(rootVersion, "id"),
    version: columnOf(rootVersion, "version"),
    action: columnOf(rootVersion, "action"),
    timestamp: columnOf(rootVersion, "timestamp"),
  };
  const rootActor = columnOf(rootVersion, "actor");
  const rootExtras = Record.fromEntries(
    keysOf(rootVersion, ["id", "version", "action", "timestamp", "actor"]).map((key) => [
      key,
      columnOf(rootVersion, key),
    ]),
  );
  const identityId = columnOf(identity, "id");
  const identityType = columnOf(identity, "type");
  const rootVersionKey = `${Table.getName(rootVersion)}_pkey`;
  const identityKey = `${Table.getName(identity)}_pkey`;
  const levelTables = (name: string) =>
    tables.levels[name] ??
    (() => {
      throw new VersionTreeError({
        message: `VersionChain: level "${name}" has no tables; were they built from this tree?`,
      });
    })();
  /** Run a write in a transaction (a savepoint inside the caller's), a race for its version a `VersionConflict`. */
  // The erased client's queries type their requirements as `unknown`; they need only `I`.
  const atomically = <A, E>(id: string, version: bigint, write: Effect.Effect<A, E, unknown>) =>
    Effect.flatMap(client, (db) =>
      // SAFETY: the write runs on the client's own transaction, which adds only `SqlError` and
      // needs only the client.
      (db.transaction(write) as Effect.Effect<A, E | SqlError, I>).pipe(
        Effect.catchIf(isUniqueOn(rootVersionKey), () =>
          Effect.fail(new VersionConflict({ id, version })),
        ),
      ),
    );

  /** The leaf a node is of now. */
  const typeOf = Effect.fnUntraced(function* (id: string) {
    if (!isNodeId(id)) return Option.none<string>();
    const db = yield* client;
    const rows: ReadonlyArray<{ readonly type: string }> = yield* db
      .select({ type: identityType })
      .from(identity)
      .where(eq(identityId, id));

    return Option.map(Array.head(rows), ({ type }) => type);
  });

  /** What one leaf's chain needs of another's, to refine a node or read it before it was refined. */
  interface ErasedLeaf {
    readonly operations: object;
    readonly load: (
      id: string,
    ) => Effect.Effect<Option.Option<Snapshot<Row, KeyedRows>>, ChainError, I>;
    readonly snapshot: (
      id: string,
      version: bigint | "head",
      type?: string,
    ) => Effect.Effect<Option.Option<Snapshot<Row, KeyedRows>>, ChainError, I>;
    readonly reachedBy: (id: string, version: bigint) => Effect.Effect<boolean, ChainError, I>;
  }

  const leafChain = (leaf: string): ErasedLeaf => {
    const path = [...tree.level(leaf).ancestors, leaf];
    const levels = path.map((name) => ({
      name,
      ...levelTables(name),
      keys: keysOf(levelTables(name).version, ["id", "version"]),
      writableKeys: writableKeysOf(levelTables(name).version, ["id", "version"]),
      stableKeys: writableKeysOf(levelTables(name).stable, ["id", "type"]),
      facts: Record.toEntries(tables.facts[name] ?? {}),
    }));
    const keyedSpec = Option.getOrUndefined(tree.level(leaf).keyed);
    const keyed = keyedSpec
      ? (() => {
          const table =
            tables.keyed[leaf] ??
            (() => {
              throw new VersionTreeError({
                message: `VersionChain: leaf "${leaf}" has no keyed table; were the tables built from this tree?`,
              });
            })();
          return {
            name: keyedSpec.name,
            table,
            key: columnOf(table, keyedSpec.name),
            columns: keysOf(table, ["id", "version", keyedSpec.name]),
            writableColumns: writableKeysOf(table, ["id", "version", keyedSpec.name]),
          };
        })()
      : undefined;
    const state = Record.fromEntries(
      levels.flatMap((level) => [
        ...level.keys.map((key) => [key, columnOf(level.version, key)] as const),
        ...level.facts.map(([key, fact]) => [key, columnOf(fact, key)] as const),
      ]),
    );

    const entries = Effect.fnUntraced(function* (id: string, newestFirst: boolean, limit: number) {
      const db = yield* client;
      const rows: ReadonlyArray<Entry> = yield* db
        .select({ version: root.version, action: root.action, timestamp: root.timestamp })
        .from(rootVersion)
        .innerJoin(identity, eq(identityId, root.id))
        .where(and(eq(root.id, id), eq(identityType, leaf)))
        .orderBy(newestFirst ? desc(root.version) : asc(root.version))
        .limit(limit);

      return rows;
    });

    const head = Effect.fn(`${leaf}.head`)(function* (id: string) {
      if (!isNodeId(id)) return Option.none<Entry>();
      const [found] = yield* entries(id, true, 1);

      return Option.fromUndefinedOr(found);
    });

    const keyedAt = Effect.fnUntraced(function* (id: string, version: bigint) {
      if (keyed === undefined) return {};
      const db = yield* client;
      const rows: ReadonlyArray<Row & { readonly __key: string }> = yield* db
        .select({
          __key: keyed.key,
          ...Record.fromEntries(keyed.columns.map((key) => [key, columnOf(keyed.table, key)])),
        })
        .from(keyed.table)
        .where(
          and(eq(columnOf(keyed.table, "id"), id), eq(columnOf(keyed.table, "version"), version)),
        )
        .orderBy(asc(keyed.key));

      // SAFETY: each row is a keyed row of the level, with its key under `__key`.
      return Record.fromEntries(rows.map(({ __key, ...values }) => [__key, values])) as KeyedRows;
    });

    /**
     * The state at `(id, version)`, or at the head (read in the same
     * statement), of a node whose type is `type` now: this leaf, or one below
     * it for a version older than its refinement.
     */
    const snapshot = Effect.fnUntraced(function* (
      id: string,
      version: bigint | "head",
      type: string = leaf,
    ) {
      if (!isNodeId(id)) return Option.none<Snapshot<Row, KeyedRows>>();
      const db = yield* client;
      const newest = Table.alias(rootVersion, "newest");
      let query = db
        .select({
          __version: root.version,
          __action: root.action,
          __timestamp: root.timestamp,
          ...state,
        })
        .from(rootVersion)
        .innerJoin(identity, eq(identityId, root.id));
      Array.forEach(levels, (level) => {
        query = query.innerJoin(
          level.version,
          and(
            eq(columnOf(level.version, "id"), root.id),
            eq(columnOf(level.version, "version"), root.version),
          ),
        );
        Array.forEach(level.facts, ([, fact]) => {
          query = query.leftJoin(
            fact,
            and(eq(columnOf(fact, "id"), root.id), eq(columnOf(fact, "version"), root.version)),
          );
        });
      });
      const at =
        version === "head"
          ? scalar(
              db
                .select({ v: max(columnOf(newest, "version")) })
                .from(newest)
                .where(eq(columnOf(newest, "id"), id)),
            )
          : version;
      // SAFETY: the query selects the level's columns, plus the version, action and timestamp under
      // `__` keys.
      const [row] = (yield* query
        .where(and(eq(root.id, id), eq(root.version, at), eq(identityType, type)))
        .limit(1)) as ReadonlyArray<Row>;

      if (row === undefined) return Option.none<Snapshot<Row, KeyedRows>>();
      const { __version, __action, __timestamp, ...values } = row;
      // SAFETY: `__version` is the root version's `version` column, a bigint.
      const found = __version as bigint;
      return Option.some({
        version: found,
        // SAFETY: `__action` is the root version's `action` column.
        action: __action as VersionAction,
        // SAFETY: `__timestamp` is the root version's timestamp column.
        timestamp: __timestamp as DateTime.Utc,
        state: values,
        keyed: yield* keyedAt(id, found),
      });
    });

    /** The head's snapshot; a head that can't be reconstructed is a defect. */
    const load = Effect.fn(`${leaf}.load`)(function* (id: string) {
      const found = yield* snapshot(id, "head");
      if (Option.isSome(found)) return found;
      const entry = yield* head(id);
      if (Option.isSome(entry)) {
        return yield* Effect.die(new BrokenChain({ type: leaf, id, version: entry.value.version }));
      }

      return Option.none<Snapshot<Row, KeyedRows>>();
    });

    /** One version at every level: the root row, each level's row, each key. */
    const writeVersion = Effect.fnUntraced(function* (
      id: string,
      version: bigint,
      action: VersionAction,
      content: { readonly state: Row; readonly keyed: KeyedRows },
      who: Actor<Row>,
    ) {
      const db = yield* client;
      yield* db.insert(rootVersion).values({
        ...who.root,
        ...definedKeys({ timestamp: who.at }),
        id,
        version,
        action,
        actor: who.actor,
      });
      // A fact table holds a row only at the versions that have a value.
      const writeFact = Effect.fnUntraced(function* ([
        key,
        fact,
      ]: (typeof levels)[number]["facts"][number]) {
        const raw = content.state[key];
        const value = Option.isOption(raw) ? raw : Option.fromUndefinedOr(raw);
        if (Option.isSome(value))
          yield* db.insert(fact).values({ id, version, [key]: value.value });
      });
      const writeLevel = Effect.fnUntraced(function* (level: (typeof levels)[number]) {
        yield* db.insert(level.version).values({
          ...Record.fromEntries(
            Record.toEntries(content.state).filter(([key]) => level.writableKeys.includes(key)),
          ),
          id,
          version,
        });
        yield* Effect.forEach(level.facts, writeFact, { concurrency: 1, discard: true });
      });
      yield* Effect.forEach(levels, writeLevel, { concurrency: 1, discard: true });
      if (keyed !== undefined) {
        const writeKeyed = Effect.fnUntraced(function* ([key, values]: [string, Row]) {
          yield* db.insert(keyed.table).values({
            ...Record.fromEntries(
              Record.toEntries(values).filter(([column]) => keyed.writableColumns.includes(column)),
            ),
            id,
            version,
            [keyed.name]: key,
          });
        });
        yield* Effect.forEach(Record.toEntries(content.keyed), writeKeyed, {
          concurrency: 1,
          discard: true,
        });
      }
    });

    /** The stable rows of `added`, for a node of this leaf. */
    const writeStable = (id: string, added: typeof levels, values: Row) =>
      Effect.forEach(
        added,
        Effect.fnUntraced(function* (level: (typeof levels)[number]) {
          const db = yield* client;
          yield* db.insert(level.stable).values({
            ...Record.fromEntries(
              Record.toEntries(values).filter(([key]) => level.stableKeys.includes(key)),
            ),
            id,
            type: leaf,
          });
        }),
        { concurrency: 1, discard: true },
      );

    const checkPrecondition = (id: string, current: bigint, { expectedVersion }: Precondition) =>
      expectedVersion === undefined || expectedVersion === current
        ? Effect.void
        : Effect.fail(new StaleVersion({ type: leaf, id, expected: expectedVersion, current }));

    const append = (
      id: string,
      previous: Entry,
      action: VersionAction,
      content: { readonly state: Row; readonly keyed: KeyedRows },
      options: WriteOptions<Row>,
    ) => {
      const version = previous.version + 1n;
      return Effect.andThen(
        checkPrecondition(id, previous.version, options),
        atomically(
          id,
          version,
          Effect.as(writeVersion(id, version, action, content, options), { id, version }),
        ),
      );
    };

    const create = Effect.fn(`${leaf}.create`)(function* (
      input: CreateInput<Row, Row, Row, KeyedRows, Row>,
    ) {
      const db = yield* client;
      if (input.id !== undefined && !isNodeId(input.id)) {
        // Not a node id the identity table can hold: refuse it as a taken one
        // would be, never as a query error.
        return yield* Effect.die(
          new VersionTreeError({ message: `${leaf}.create: "${input.id}" is not a UUID` }),
        );
      }
      const write = Effect.fn("VersionChain.create.write")(function* () {
        // SAFETY: the insert returns the identity table's `id`.
        const inserted = (yield* db
          .insert(identity)
          .values({
            ...input.identity,
            ...definedKeys({ id: input.id === undefined ? undefined : input.id }),
            type: leaf,
          })
          .returning({ id: identityId })) as ReadonlyArray<{ readonly id: string }>;
        const { id } = Array.getUnsafe(inserted, 0);
        yield* writeStable(id, levels, present(input.stable ?? {}));
        yield* writeVersion(
          id,
          0n,
          "create",
          {
            state: present(input.state),
            keyed: Record.fromEntries(
              Record.toEntries(input.keyed ?? {}).map(([key, values]) => [key, present(values)]),
            ),
          },
          input,
        );

        return { id, version: 0n };
      });
      const id = input.id ?? "";
      return yield* atomically(id, 0n, write()).pipe(
        Effect.catchIf(isUniqueOn(identityKey), () =>
          Effect.fail(new NodeAlreadyExists({ type: leaf, id })),
        ),
      );
    });

    const merge = (
      input: UpdateInput<Row, Row, Readonly<globalThis.Record<string, Option.Option<Row>>>>,
      allowDeleted: boolean,
    ) =>
      Effect.gen(function* () {
        const found = yield* load(input.id);
        if (Option.isNone(found) || (found.value.action === "delete" && !allowDeleted)) {
          return yield* new NodeNotFound({ type: leaf, id: input.id });
        }
        return yield* append(
          input.id,
          found.value,
          "update",
          {
            state: { ...found.value.state, ...present(input.patch) },
            keyed: applyKeyed(found.value.keyed, input.keyed),
          },
          input,
        );
      });

    const update = Effect.fn(`${leaf}.update`)(function* (
      input: UpdateInput<Row, Row, Readonly<globalThis.Record<string, Option.Option<Row>>>>,
    ) {
      return yield* merge(input, false);
    });

    const restore = Effect.fn(`${leaf}.restore`)(function* (
      input: UpdateInput<Row, Row, Readonly<globalThis.Record<string, Option.Option<Row>>>>,
    ) {
      return yield* merge(input, true);
    });

    /** Move a node from the leaf above, `from`, to this one: its type, then the stable rows it gains. */
    const moveDown = Effect.fnUntraced(function* (
      id: string,
      from: string,
      version: bigint,
      stable: Row,
    ) {
      const db = yield* client;
      const moved: ReadonlyArray<unknown> = yield* db
        .update(identity)
        .set({ type: leaf })
        .where(and(eq(identityId, id), eq(identityType, from)))
        .returning({ id: identityId });
      // Another writer refined it since the head was read.
      if (Array.isReadonlyArrayEmpty(moved)) return yield* new VersionConflict({ id, version });
      return yield* writeStable(id, levels.slice(path.indexOf(from) + 1), stable);
    });

    const save = Effect.fn(`${leaf}.save`)(function* (input: SaveInput<Row, Row, KeyedRows, Row>) {
      const { id } = input;
      const from = yield* typeOf(id);
      const source = Option.flatMap(from, (type) =>
        path.includes(type) ? Record.get(chains, type) : Option.none(),
      );
      const found = Option.isSome(source)
        ? yield* source.value.load(id)
        : Option.none<Snapshot<Row, KeyedRows>>();
      if (Option.isNone(from) || Option.isNone(found)) {
        return yield* new NodeNotFound({ type: leaf, id });
      }
      const latest = found.value;
      yield* checkPrecondition(id, latest.version, input);
      const version = latest.version + 1n;
      const content = {
        state: { ...latest.state, ...present(input.patch) },
        keyed:
          input.keyed === undefined
            ? latest.keyed
            : Record.map(input.keyed, (row, key) => ({ ...latest.keyed[key], ...present(row) })),
      };
      const write = Effect.fnUntraced(function* () {
        if (from.value !== leaf) {
          yield* moveDown(id, from.value, version, present(input.stable ?? {}));
        }
        yield* writeVersion(id, version, input.action ?? "update", content, input);

        return { id, version };
      });
      return yield* atomically(id, version, write());
    });

    const stable = Effect.fn(`${leaf}.stable`)(function* (id: string) {
      if (!isNodeId(id)) return Option.none<Row>();
      const db = yield* client;
      let query = db
        .select({
          __id: identityId,
          ...Record.fromEntries(
            levels.flatMap((level) =>
              keysOf(level.stable, ["id", "type"]).map((key) => [key, columnOf(level.stable, key)]),
            ),
          ),
        })
        .from(identity);
      Array.forEach(levels, (level) => {
        query = query.innerJoin(level.stable, eq(columnOf(level.stable, "id"), identityId));
      });
      const [row]: ReadonlyArray<Row> = yield* query
        .where(and(eq(identityId, id), eq(identityType, leaf)))
        .limit(1);

      if (row === undefined) return Option.none<Row>();
      const { __id: _, ...values } = row;
      return Option.some<Row>(values);
    });

    const log = Effect.fn(`${leaf}.log`)(function* (id: string, { before, limit }: LogWindow) {
      if (!isNodeId(id) || limit < 1) return [];
      const db = yield* client;
      const rows: ReadonlyArray<LogEntry<Row>> = yield* db
        .select({ ...root, actor: rootActor, root: rootExtras })
        .from(rootVersion)
        .innerJoin(identity, eq(identityId, root.id))
        .where(
          and(
            eq(root.id, id),
            eq(identityType, leaf),
            ...(before === undefined ? [] : [lt(root.version, before)]),
          ),
        )
        .orderBy(desc(root.version))
        .limit(Math.trunc(limit));

      return rows;
    });

    /** Whether this leaf's own level has a row at or before `version`: the node was refined to it by then. */
    const reachedBy = Effect.fnUntraced(function* (id: string, version: bigint) {
      const db = yield* client;
      const own = levelTables(leaf).version;
      const rows: ReadonlyArray<unknown> = yield* db
        .select({ version: columnOf(own, "version") })
        .from(own)
        .where(and(eq(columnOf(own, "id"), id), lte(columnOf(own, "version"), version)))
        .limit(1);

      return Array.isReadonlyArrayNonEmpty(rows);
    });

    const versionAt = Effect.fn(`${leaf}.versionAt`)(function* (id: string, version: bigint) {
      if (!isNodeId(id)) return Option.none();
      const then = yield* Effect.findFirst(
        Array.reverse(path).filter((name) => tree.level(name).isLeaf),
        (name) => chainOf(name).reachedBy(id, version),
      );
      if (Option.isNone(then)) return Option.none();
      const found = yield* chainOf(then.value).snapshot(id, version, leaf);

      return Option.map(found, (at) => ({ ...at, type: then.value }));
    });

    const softDelete = Effect.fn(`${leaf}.delete`)(function* (
      id: string,
      options: WriteOptions<Row>,
    ) {
      const found = yield* load(id);
      if (Option.isNone(found)) return yield* new NodeNotFound({ type: leaf, id });
      if (found.value.action === "delete") {
        return { id, version: found.value.version, alreadyDeleted: true };
      }
      const written = yield* append(id, found.value, "delete", found.value, options);

      return { ...written, alreadyDeleted: false };
    });

    const getVersion = Effect.fn(`${leaf}.getVersion`)(function* (id: string, version: bigint) {
      const found = yield* snapshot(id, version);
      if (Option.isNone(found)) return yield* new VersionNotFound({ type: leaf, id, version });

      return found.value;
    });

    const restoreVersion = Effect.fn(`${leaf}.restoreVersion`)(function* (
      id: string,
      version: bigint,
      options: WriteOptions<Row>,
    ) {
      // Read the whole historical state first, so an unreconstructable
      // version fails before the chain is touched.
      const found = yield* snapshot(id, version);
      if (Option.isNone(found)) return yield* new VersionNotFound({ type: leaf, id, version });
      const latest = yield* head(id);
      if (Option.isNone(latest)) return yield* new VersionNotFound({ type: leaf, id, version });
      // An `update`, not a fourth action: `action` stays the currency and
      // tombstone axis every view reads.
      return yield* append(id, latest.value, "update", found.value, options);
    });

    const history = Effect.fn(`${leaf}.history`)(function* (
      id: string,
      limit: number = MAX_HISTORY_LIMIT,
    ) {
      if (!isNodeId(id)) return yield* new NodeNotFound({ type: leaf, id });
      const bounded = Math.max(1, Math.min(Math.trunc(limit), MAX_HISTORY_LIMIT));
      const found = yield* entries(id, false, bounded);
      if (Array.isReadonlyArrayEmpty(found)) return yield* new NodeNotFound({ type: leaf, id });

      return found;
    });

    const setPointer = Effect.fn(`${leaf}.setPointer`)(function* (input: PointerInput<string>) {
      const { id } = input;
      const pointer = tables.pointers[input.pointer];
      if (pointer === undefined) {
        return yield* Effect.die(
          new VersionTreeError({
            message: `VersionChain: no "${input.pointer}" pointer log; name it in VersionTree.tables' root.pointers`,
          }),
        );
      }
      const found = yield* head(id);
      if (Option.isNone(found)) return yield* new NodeNotFound({ type: leaf, id });
      const current = found.value.version;
      yield* checkPrecondition(id, current, input);
      if (
        Option.isSome(input.version) &&
        (input.version.value < 0n || input.version.value > current)
      ) {
        return yield* new VersionNotFound({ type: leaf, id, version: input.version.value });
      }
      const db = yield* client;
      // SAFETY: the insert returns the pointer log's `seq`, a bigint.
      const rows = (yield* db
        .insert(pointer)
        .values({
          id,
          version: input.version,
          actor: input.actor,
          ...definedKeys({ at: input.at === undefined ? undefined : input.at }),
        })
        .returning({ seq: columnOf(pointer, "seq") })) as ReadonlyArray<{ readonly seq: bigint }>;

      return { id, seq: Array.getUnsafe(rows, 0).seq };
    });

    // SAFETY: the client's builders are erased, so an operation's failures and
    // requirements infer as `unknown`; they are the client's own.
    return cast<object, ErasedLeaf>({
      operations: {
        create,
        update,
        restore,
        save,
        delete: softDelete,
        restoreVersion,
        stable,
        head,
        load,
        getVersion,
        versionAt,
        log,
        history,
        setPointer,
      },
      load,
      snapshot,
      reachedBy,
    });
  };

  const chains: Readonly<globalThis.Record<string, ErasedLeaf>> = Record.fromEntries(
    tree.leaves.map((leaf) => [leaf, leafChain(leaf)]),
  );
  const chainOf = (leaf: string): ErasedLeaf =>
    Option.getOrElse(Record.get(chains, leaf), () => {
      throw new VersionTreeError({ message: `VersionChain: no leaf "${leaf}"` });
    });

  // SAFETY: one chain per leaf of `tree`, keyed by the leaf, which is the shape `VersionChain` maps.
  return cast<object, VersionChain<S, T, I>>(Record.map(chains, (chain) => chain.operations));
};

export type { VersionAction };
