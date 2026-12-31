/**
 * An effect-domain aggregate's repository and history over a `VersionTree`:
 * an instance is a node of its type's leaf, each save a version, and a
 * refinement a move to a leaf below.
 *
 *     const works = OntologyTree.make(Works)
 *     const WorksLive = InstanceRepository.layer(Works, { ...works, client: Db })
 *
 *     Transaction.atomically(Aggregate.execute(Works, id, new Retitle({ title: "Emma" })))
 *
 * Run it with effect-domain's `SqlTransaction.layer` over the same database's
 * `SqlClient`, which `Db.layer` provides for its first database.
 */
import * as Aggregate from "@thomasfosterau/effect-domain/Aggregate";
import type { StoredStateInvalid } from "@thomasfosterau/effect-domain/Errors";
import type * as History from "@thomasfosterau/effect-domain/History";
import * as OpenStatement from "@thomasfosterau/effect-domain/OpenStatement";
import type * as Repository from "@thomasfosterau/effect-domain/Repository";
import * as SqlTransaction from "@thomasfosterau/effect-domain/SqlTransaction";
import * as Stamp from "@thomasfosterau/effect-domain/Stamp";
import type * as Type from "@thomasfosterau/effect-domain/Type";
import type * as Client from "@thomasfosterau/effect-orm/Client";
import { eq } from "@thomasfosterau/effect-orm/Expr";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { cast } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  bind,
  type Binding,
  fail,
  fromLocales,
  type KeyedRows,
  type Row,
  toColumns,
  toFields,
  toLocales,
} from "./internal/binding.ts";
import * as Failures from "./internal/failures.ts";
import { STATEMENTS_FIELD } from "./OntologyTree.ts";
import * as VersionChain from "./VersionChain.ts";
import { type AnyTables, columnOf, type Tree, VersionTreeError } from "./VersionTree.ts";

/** The client operations a repository uses: a single-database `Client`, or `db.<name>` of a larger one. */
export type RepositoryClient = Pick<
  Client.AnyDatabaseClient,
  "select" | "insert" | "update" | "deleteFrom" | "transaction" | "sql"
>;

/** The aggregate `layer` stores: one declared on a root type (`Aggregate.forRoot`). */
export type Rooted<
  Name extends string,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
> = Aggregate.Aggregate<Name, Id, Type.Instance<Members>, Event, Command, Rejection> & {
  readonly members: ReadonlyArray<Members>;
};

/** What `layer` stores an aggregate's instances in. */
export interface Options<S, T extends AnyTables, I> {
  /** `OntologyTree.make`'s tree, or your own with a leaf per type of the aggregate. */
  readonly tree: Tree<S>;
  readonly tables: T;
  readonly client: Context.Key<I, RepositoryClient>;
  /** Each type's leaf, where it isn't the type's own name: `OntologyTree.make`'s, for its tree. */
  readonly leaves?: Readonly<globalThis.Record<string, string>>;
  /**
   * The root version table's keys for a change's details, where they aren't
   * `note`, `minor` and `proposedBy`.
   */
  readonly details?: { readonly [K in keyof History.Details]?: string };
}

type Leaf<I> = VersionChain.LeafChain<Row, Row, Row, Row, Row, KeyedRows, never, Row, string, I>;

/** The value of `row`'s nullable text column `key`. */
const textIn = (row: Row, key: string): Option.Option<string> => {
  const value = row[key];
  return Option.isOption(value) ? Option.filter(value, Predicate.isString) : Option.none();
};

/** The action of the version `entry`, which `previous` came before. */
const actionOf = (
  entry: VersionChain.Entry,
  previous: Option.Option<VersionChain.Entry>,
): History.Action => {
  if (entry.action === "create") return "create";
  const was = Option.exists(previous, ({ action }) => action === "delete");
  const is = entry.action === "delete";
  if (was === is) return "update";
  return is ? "archive" : "restore";
};

/**
 * `aggregate`'s `Repository` and `History`, on the tables of `options`. Its
 * id must encode to a UUID.
 *
 * - Every declared field needs a column of the field's own type on its leaf's
 *   path: on a version table, a stable table (a write-once field) or a fact
 *   table. An optional field's column is nullable.
 * - `load` decodes with the aggregate's `stored` schema, so a declared
 *   upgrade reads older rows; one that doesn't decode is `StoredStateInvalid`.
 * - `save` fails `VersionConflict` when the head has moved or the id is taken
 *   (`AGG-001`), and `ConstraintViolated` for a named constraint
 *   (`AGG-003`). An instance whose type is below its leaf is refined to it.
 * - An archived instance's versions are tombstones, so the current-version
 *   views leave it out; it is still loaded, and restoring it brings it back.
 *
 * Every operation runs on the open transaction and dies without one
 * (`TX-002`). Throws `VersionTreeError` when a type has no leaf, a field no
 * column, or a change's details no root version column.
 */
export const layer = <
  Name extends string,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  S,
  T extends AnyTables,
  I,
>(
  aggregate: Rooted<Name, Members, Id, Event, Command, Rejection>,
  options: Options<S, T, I>,
): Layer.Layer<Repository.For<Name> | History.For<Name>, never, I> => {
  type State = Type.Instance<Members>;
  const { tree, tables, client } = options;
  const port = `InstanceRepository(${aggregate.name})`;
  const detail = { note: "note", minor: "minor", proposedBy: "proposedBy", ...options.details };
  Array.forEach(Record.values(detail), (key) => columnOf(tables.root.version, key));
  // SAFETY: every leaf of the chain has these operations over rows keyed by field.
  const chain = cast<object, Readonly<globalThis.Record<string, Leaf<I>>>>(
    VersionChain.make({ tree, tables, client }),
  );
  const bindings: ReadonlyArray<Binding> = Array.map(aggregate.members, (type) =>
    bind(tree, tables, type, options.leaves?.[type.name] ?? type.name),
  );
  const keepsStatements = (leaf: string): boolean =>
    Array.some([...tree.level(leaf).ancestors, leaf], (name) =>
      Option.exists(Option.fromUndefinedOr(tables.levels[name]), ({ version }) =>
        Record.has(Table.getColumns(version), STATEMENTS_FIELD),
      ),
    );
  const encodeId = Schema.encodeSync(aggregate.id);
  const decodeStored = Schema.decodeUnknownEffect(aggregate.stored);
  const encodeStatements = Schema.encodeUnknownEffect(OpenStatement.Statements);
  const identityId = columnOf(tables.root.identity, "id");
  const identityType = columnOf(tables.root.identity, "type");

  const chainOf = (leaf: string): Leaf<I> =>
    Option.getOrElse(Record.get(chain, leaf), () => fail(`${port}: no leaf "${leaf}"`));

  /** What the instance `key` is now: its type's binding, or none for an id no instance has. */
  const located = Effect.fnUntraced(function* (key: string) {
    if (!VersionChain.isNodeId(key)) return Option.none<Binding>();
    const db = yield* client;
    const rows: ReadonlyArray<{ readonly type: unknown }> = yield* db
      .select({ type: identityType })
      .from(tables.root.identity)
      .where(eq(identityId, key));

    return Option.flatMap(Array.head(rows), ({ type }) =>
      Array.findFirst(bindings, ({ leaf }) => leaf === type),
    );
  });

  /** The instance a leaf's columns hold. */
  const instanceOf = Effect.fnUntraced(function* (
    binding: Binding,
    key: string,
    stable: Row,
    { state, keyed }: { readonly state: Row; readonly keyed: KeyedRows },
  ) {
    const open = state[STATEMENTS_FIELD];
    // The column decoded them, so they encode again.
    const statements = yield* Effect.orDie(
      encodeStatements(Option.isOption(open) ? Option.getOrElse(open, () => []) : []),
    );
    const localisation = fromLocales(binding, keyed);
    return yield* Effect.mapError(
      decodeStored({
        type: binding.type.name,
        fields: toFields(binding, { ...stable, ...state }),
        statements,
        ...(Option.isSome(localisation) && { localisation: localisation.value }),
      }),
      Failures.storedStateInvalid(aggregate.name, key),
    );
  });

  /** The head, and the binding it was read with. A type only moves down, so a move under the read ends. */
  const current = (
    key: string,
    seen: Option.Option<Binding> = Option.none(),
  ): Effect.Effect<
    Option.Option<{ readonly binding: Binding; readonly loaded: Repository.Loaded<State> }>,
    VersionChain.ChainError | StoredStateInvalid,
    I
  > =>
    Effect.gen(function* () {
      const found = yield* located(key);
      if (Option.isNone(found)) return Option.none();
      const binding = found.value;
      if (Option.exists(seen, ({ leaf }) => leaf === binding.leaf)) return Option.none();
      const leaf = chainOf(binding.leaf);
      const snapshot = yield* leaf.load(key);
      const stable = yield* leaf.stable(key);
      if (Option.isNone(snapshot) || Option.isNone(stable)) return yield* current(key, found);
      const state = yield* instanceOf(binding, key, stable.value, snapshot.value);

      return Option.some({ binding, loaded: { state, version: snapshot.value.version } });
    });

  const changeOf = (
    entry: VersionChain.LogEntry<Row>,
    previous: Option.Option<VersionChain.Entry>,
  ): History.Change => ({
    action: actionOf(entry, previous),
    at: entry.timestamp,
    actor: entry.actor,
    details: {
      note: textIn(entry.root, detail.note),
      minor: entry.root[detail.minor] === true,
      proposedBy: textIn(entry.root, detail.proposedBy),
    },
  });

  /** The versions of a log a page asked for, and one more to tell what the last did. */
  const changes = (log: ReadonlyArray<VersionChain.LogEntry<Row>>): ReadonlyArray<History.Entry> =>
    Array.map(log, (entry, index) => ({
      version: entry.version,
      change: changeOf(entry, Array.get(log, index + 1)),
    }));

  const write = Effect.fnUntraced(function* (
    key: string,
    { expected, state, change }: Repository.Save<Id, State>,
  ) {
    const found = Array.findFirst(bindings, ({ type }) => type.name === state.type);
    if (Option.isNone(found)) {
      return yield* Effect.die(
        new VersionTreeError({ message: `${port}: "${state.type}" is not one of its types` }),
      );
    }
    const binding = found.value;
    const { leaf } = binding;
    const hasStatements = Array.isReadonlyArrayNonEmpty(state.statements);
    if (hasStatements && !keepsStatements(leaf)) {
      return yield* Effect.die(
        new VersionTreeError({
          message: `${port}: leaf "${leaf}" has no "${STATEMENTS_FIELD}" column for ${key}'s open statements`,
        }),
      );
    }
    const columns = toColumns(binding, state.fields);
    const content = {
      id: key,
      stable: columns.stable,
      ...(Option.isSome(tree.level(leaf).keyed) && { keyed: toLocales(binding, state) }),
      actor: change.actor,
      at: change.at,
      root: {
        [detail.note]: change.details.note,
        [detail.minor]: change.details.minor,
        [detail.proposedBy]: change.details.proposedBy,
      },
    };
    const row = {
      ...columns.state,
      ...(keepsStatements(leaf) && {
        [STATEMENTS_FIELD]: hasStatements ? Option.some(state.statements) : Option.none(),
      }),
    };
    if (Option.isNone(expected)) return yield* chainOf(leaf).create({ ...content, state: row });
    return yield* chainOf(leaf).save({
      ...content,
      patch: row,
      action: Stamp.isArchived(binding.type, state.fields) ? "delete" : "update",
      expectedVersion: expected.value,
    });
  });

  return Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Effect.context<I>();
      const { sql } = yield* client;
      /** Run a chain operation on the open transaction. */
      const open = <A, E>(effect: Effect.Effect<A, E, I>) =>
        Effect.andThen(
          SqlTransaction.openClient(sql, port),
          Effect.provideContext(effect, context),
        );
      const read = <A>(
        key: string,
        effect: Effect.Effect<A, VersionChain.ChainError | StoredStateInvalid, I>,
      ) => Effect.catch(open(effect), Failures.fromRead(aggregate.name, key));

      const load = Effect.fn(`${aggregate.name}.load`)(function* (id: Id) {
        const key = encodeId(id);
        const found = yield* read(key, current(key));
        return yield* Aggregate.scopeLoaded(
          aggregate,
          id,
          Option.map(found, ({ loaded }) => loaded),
        );
      });

      const save = Effect.fn(`${aggregate.name}.save`)(function* (
        saved: Repository.Save<Id, State>,
      ) {
        const key = encodeId(saved.id);
        const { version } = yield* Effect.catch(
          open(write(key, saved)),
          Failures.fromWrite(aggregate.name, key),
        );

        return version;
      });

      const entries = Effect.fn(`${aggregate.name}.history.entries`)(function* (
        id: Id,
        { before, limit }: History.Window,
      ) {
        const key = encodeId(id);
        const found = yield* read(key, current(key));
        // The versions are the tenant's only if the instance is (`TENANT-001`).
        yield* Aggregate.scopeLoaded(
          aggregate,
          id,
          Option.map(found, ({ loaded }) => loaded),
        );
        if (Option.isNone(found) || limit < 1) return [];
        const log = yield* read(
          key,
          chainOf(found.value.binding.leaf).log(key, {
            ...(before !== undefined && { before }),
            limit: limit + 1,
          }),
        );

        return Array.take(changes(log), limit);
      });

      /** Version `version` as the type the instance was then. */
      const past = Effect.fnUntraced(function* (key: string, version: Repository.Version) {
        const now = yield* located(key);
        if (Option.isNone(now)) return Option.none();
        const leaf = chainOf(now.value.leaf);
        const snapshot = yield* leaf.versionAt(key, version);
        const stable = yield* leaf.stable(key);
        const log = yield* leaf.log(key, { before: version + 1n, limit: 2 });
        const entry = Array.head(changes(log));
        if (Option.isNone(snapshot) || Option.isNone(stable) || Option.isNone(entry)) {
          return Option.none();
        }
        const then = Array.findFirst(bindings, (binding) => binding.leaf === snapshot.value.type);
        if (Option.isNone(then)) return Option.none();
        const state = yield* instanceOf(then.value, key, stable.value, snapshot.value);

        return Option.some<History.Past<State>>({ ...entry.value, state });
      });

      const at = Effect.fn(`${aggregate.name}.history.at`)(function* (
        id: Id,
        version: Repository.Version,
      ) {
        const key = encodeId(id);
        const found = yield* read(key, past(key, version));
        yield* Aggregate.scopeLoaded(aggregate, id, found);

        return found;
      });

      return Context.make(aggregate.Repository, aggregate.Repository.of({ load, save })).pipe(
        Context.add(aggregate.History, aggregate.History.of({ entries, at })),
      );
    }),
  );
};
