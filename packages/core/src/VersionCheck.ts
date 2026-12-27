/**
 * Compares a database's declaration with the one on another branch, such as
 * `trunk`: what `effect-orm check --base` runs. It needs no database.
 *
 * A database that ran the base's versions won't run them again, so they have
 * to stay as they are. Losses have to be declared by the version that makes
 * them.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Database from "./Database.ts";
import type { Rename } from "./internal/version.ts";
import * as Migration from "./Migration.ts";
import * as Snapshot from "./Snapshot.ts";

/** What one version changes, or an edit of the declaration without one. */
export interface VersionChange {
  /** None for changes no version makes. */
  readonly version: Option.Option<string>;
  readonly statements: ReadonlyArray<string>;
  /** What it can lose, as the version declares (`drops` and `lossy`). */
  readonly accepted: ReadonlyArray<string>;
  /** What the version of the app deployed before may not work with: drops, renames, required columns. */
  readonly breaking: ReadonlyArray<string>;
}

export interface Report {
  /** Why the branch must not be merged, one line each. Empty when it is fine. */
  readonly problems: ReadonlyArray<string>;
  /** What merging it does to a database at the base, in order. */
  readonly changes: ReadonlyArray<VersionChange>;
}

export interface CheckOptions {
  readonly renderer: Migration.Renderer;
  /** The declaration on the base branch. */
  readonly base: Database.AnyDatabase;
  /** The declaration to check. */
  readonly database: Database.AnyDatabase;
}

/** `version "split-name"`, or `version step 2` for one without a name. */
const label = (steps: ReadonlyArray<Database.Step>, i: number) =>
  `version ${Migration.versionLabel(Array.getUnsafe(steps, i), i)}`;

const nameAt = (database: Database.AnyDatabase, i: number) =>
  Option.flatMap(Array.get(database.steps, i), (s) => s.name);

const namesOf = ({ steps }: Database.AnyDatabase) => steps.flatMap((s) => Option.toArray(s.name));

/** The base's versions have to come first, in the same order. */
const orderProblems = ({ base, database }: CheckOptions): ReadonlyArray<string> => {
  const known = HashSet.fromIterable(namesOf(base));
  const kept = HashSet.fromIterable(namesOf(database));
  const removed = base.steps.flatMap((step, i) => {
    const gone = Option.match(step.name, {
      // Databases know it by its position, so it may have a name by now.
      onNone: () =>
        i >= database.steps.length ||
        Option.exists(nameAt(database, i), (name) => HashSet.has(known, name)),
      onSome: (name) => !HashSet.has(kept, name),
    });
    return gone
      ? [`${label(base.steps, i)} is gone. Restore it, or rebase if this branch never had it.`]
      : [];
  });
  if (Array.isReadonlyArrayNonEmpty(removed)) return removed;
  const moved = Array.findFirstIndex(
    base.steps,
    (step, i) => Option.isSome(step.name) && !Equal.equals(step.name, nameAt(database, i)),
  );
  return Option.toArray(
    Option.map(
      moved,
      (i) =>
        `${label(database.steps, i)} comes before ${label(base.steps, i)}, which the base has in its place. Keep the base's versions first, in the same order.`,
    ),
  );
};

const statesOf = (
  { steps }: Database.AnyDatabase,
  last: Snapshot.Snapshot,
  renderer: Migration.Renderer,
) => [...steps.map((s) => Snapshot.fromDatabase(s.before, renderer.dialect)), last];

type State = HashMap.HashMap<string, Snapshot.ObjectSnapshot>;

const only = (state: State, key: string): Snapshot.Snapshot => ({
  version: 2,
  objects: Option.toArray(HashMap.get(state, key)),
});

/**
 * How one object's history differs. Its definition in the base's last state
 * is the one to edit; those before it are what databases have been through.
 */
const objectProblem = (
  key: string,
  before: ReadonlyArray<State>,
  after: ReadonlyArray<State>,
  versionAt: (state: number) => string,
): Option.Option<string> => {
  const was = before.map((s) => HashMap.get(s, key));
  const is = after.map((s) => HashMap.get(s, key));
  const latest = Array.getUnsafe(was, was.length - 1);
  const since = Option.match(
    Array.findLastIndex(was, (o) => !Equal.equals(o, latest)),
    { onNone: () => 0, onSome: (i) => i + 1 },
  );
  const edited = Array.findFirstIndex(was, (o, i) => i < since && !Equal.equals(o, is[i]));
  if (Option.isSome(edited)) {
    const i = edited.value;
    const changes = Snapshot.diff(
      only(Array.getUnsafe(before, i), key),
      only(Array.getUnsafe(after, i), key),
    );
    return Option.some(
      `${versionAt(i)} was changed: ${changes.map(Snapshot.describe).join(", ")}. Restore it, and make the change in a new version.`,
    );
  }
  const again = Array.findFirstIndex(is, (o, i) => i > since && !Equal.equals(o, is[i - 1]));
  return Option.map(
    again,
    (i) =>
      `${versionAt(i)} was changed: it now changes ${key} too. Restore it, and make the change in a new version.`,
  );
};

const describeRename = (r: Rename) =>
  Predicate.isTagged(r, "Table")
    ? `rename ${r.table.replace(":", " ")} to ${r.to}`
    : `rename column ${r.table.replace(/^table:/, "")}.${r.from} to ${r.to}`;

/** What a version of the base does besides the objects it lists. */
const stepProblems = (
  version: string,
  was: Database.Step,
  is: Database.Step,
): ReadonlyArray<string> => [
  ...(Equal.equals(was.renames, is.renames)
    ? []
    : [`${version} was changed: its renames are different. Restore them.`]),
  ...(HashSet.isSubset(was.accepts, is.accepts)
    ? []
    : [
        `${version} was changed: it no longer declares every loss it did. Restore its drops and lossy.`,
      ]),
  ...(Option.isSome(was.run) === Option.isSome(is.run)
    ? []
    : [
        Option.isSome(was.run)
          ? `${version} was changed: it no longer runs its data step. Restore it.`
          : `${version} was changed: it now runs a data step, which databases that have run it would skip. Add a new version for it.`,
      ]),
];

/** Kinds that queries name, so dropping one breaks an app that still does. */
const queried = HashSet.make("table", "view", "materializedView", "virtual_table", "function");

/** Whether an insert that leaves the column out fails. */
const required = (c: Snapshot.ColumnSnapshot) => c.notNull && !Snapshot.fillable(c);

const breaks = (from: Snapshot.Snapshot, to: Snapshot.Snapshot): ReadonlyArray<string> => {
  return Snapshot.diff(from, to).flatMap((change) => {
    if (Predicate.isTagged(change, "Drop"))
      return HashSet.has(queried, change.object.kind) ? [Snapshot.describe(change)] : [];
    if (!Predicate.isTagged(change, "AlterTable")) return [];
    const name = (c: Snapshot.ColumnSnapshot) => `column ${change.after.name}.${c.name}`;
    return change.columns.flatMap((c) => {
      if (Predicate.isTagged(c, "DropColumn")) return [`drop ${name(c.column)}`];
      if (Predicate.isTagged(c, "AddColumn"))
        return required(c.column) ? [`require ${name(c.column)}`] : [];
      return required(c.after) && !required(c.before) ? [`require ${name(c.after)}`] : [];
    });
  });
};

interface Checked {
  readonly problems: ReadonlyArray<string>;
  readonly change: VersionChange;
}

/** The checked change, or why its dialect can't make it. */
const orUnsupported = (
  what: string,
  version: Option.Option<string>,
  checked: Effect.Effect<Checked, Migration.UnsupportedChangeError>,
) =>
  Effect.map(
    Effect.result(checked),
    Result.getOrElse((error): Checked => ({
      problems: [`${what} can't be applied: ${error.message}`],
      change: { version, statements: [], accepted: [], breaking: [] },
    })),
  );

/** What the branch changes in the base's latest declaration, without a version. */
const checkEdit = (renderer: Migration.Renderer, from: Snapshot.Snapshot, to: Snapshot.Snapshot) =>
  orUnsupported(
    "a change without a version",
    Option.none(),
    Effect.map(Migration.renderEffect(renderer, from, to), ({ losses, statements }) => ({
      problems: losses.map(
        (l) =>
          `no version declares that it would ${l.description}. Make the change in a new version (Database.add), and name it in drops or lossy.`,
      ),
      change: { version: Option.none(), statements, accepted: [], breaking: breaks(from, to) },
    })),
  );

/** What a version the base doesn't have changes. */
const checkVersion = (
  renderer: Migration.Renderer,
  steps: ReadonlyArray<Database.Step>,
  i: number,
  from: Snapshot.Snapshot,
  to: Snapshot.Snapshot,
) => {
  const step = Array.getUnsafe(steps, i);
  const version = label(steps, i);
  return orUnsupported(
    version,
    step.name,
    Effect.map(Migration.renderStep(renderer, step, i, from, to), (rendered) => {
      const [accepted, undeclared] = Array.partition(rendered.losses, (l) =>
        HashSet.has(rendered.accepts, l.key) ? Result.succeed(l) : Result.fail(l),
      );
      return {
        problems: undeclared.map(
          (l) =>
            `${version} would ${l.description}, and doesn't declare it. Name it in the version's drops or lossy.`,
        ),
        change: {
          version: Option.some(Option.getOrElse(step.name, () => `step ${i + 1}`)),
          statements: [...rendered.step.expand, ...rendered.step.contract],
          accepted: accepted.map((l) => l.description),
          breaking: [...step.renames.map(describeRename), ...breaks(rendered.renamed, to)],
        },
      };
    }),
  );
};

/**
 * Check a declaration against the base branch's. It finds a problem when:
 *
 * - a version the base has is gone, reordered, or changed: an old definition,
 *   its renames, the losses it declares, or whether it runs a data step;
 * - a change can lose data and no new version declares it;
 * - the dialect can't make a change.
 *
 * Editing a latest definition without a version is fine when it loses
 * nothing. The code inside a version's `run` can't be compared.
 */
export const check = Effect.fn("effect-orm.versions.check")(function* (options: CheckOptions) {
  const { base, database, renderer } = options;
  const order = orderProblems(options);
  if (Array.isReadonlyArrayNonEmpty(order)) {
    const report: Report = { problems: order, changes: [] };
    return report;
  }
  const merged = base.steps.length;
  const was = statesOf(base, Snapshot.fromDatabase(base, renderer.dialect), renderer);
  const is = statesOf(database, Snapshot.fromDatabase(database, renderer.dialect), renderer);
  const before = was.map(Snapshot.byKey);
  const after = is.slice(0, merged + 1).map(Snapshot.byKey);
  const keys = [
    ...HashSet.fromIterable([...before, ...after].flatMap((s) => [...HashMap.keys(s)])),
  ];
  const versionAt = (state: number) =>
    state === 0 ? "the first version" : label(base.steps, state - 1);
  const history = [
    ...keys.flatMap((key) => Option.toArray(objectProblem(key, before, after, versionAt))),
    ...base.steps.flatMap((step, i) =>
      stepProblems(label(base.steps, i), step, Array.getUnsafe(database.steps, i)),
    ),
  ];

  const edit = yield* checkEdit(
    renderer,
    Array.getUnsafe(was, merged),
    Array.getUnsafe(is, merged),
  );
  const versions = yield* Effect.forEach(
    database.steps.slice(merged),
    (_, n) => {
      const i = merged + n;
      return checkVersion(
        renderer,
        database.steps,
        i,
        Array.getUnsafe(is, i),
        Array.getUnsafe(is, i + 1),
      );
    },
    { concurrency: 1 },
  );
  const edited = Array.isReadonlyArrayNonEmpty(edit.change.statements);
  const report: Report = {
    problems: [...history, ...edit.problems, ...versions.flatMap((v) => v.problems)],
    changes: [...(edited ? [edit.change] : []), ...versions.map((v) => v.change)],
  };

  return report;
});
