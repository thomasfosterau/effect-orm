/**
 * Named versions (`Database.add`): what one lists, checked against the
 * version before it and resolved to the names the migrator compares.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { DeclarationError } from "../DeclarationError.ts";
import * as SchemaObject from "../SchemaObject.ts";
import * as Table from "../Table.ts";

type Objects = globalThis.Record<string, Table.AnyTable | SchemaObject.SchemaObject>;

/** A table or column a version renames, by SQL name. `table` is the old table's key. */
export type Rename =
  | {
      readonly _tag: "Table";
      readonly table: string;
      readonly to: string;
      /** The table's key once it is renamed. */
      readonly toKey: string;
    }
  | {
      readonly _tag: "Column";
      readonly table: string;
      readonly from: string;
      readonly to: string;
    };

export interface Changes {
  readonly drops?: ReadonlyArray<string>;
  readonly lossy?: ReadonlyArray<string>;
  readonly renames?: Readonly<globalThis.Record<string, string>>;
}

export interface Resolved {
  /** Every object of the next version. */
  readonly objects: Objects;
  readonly renames: ReadonlyArray<Rename>;
  /** The losses the version accepts, as `lossKey` names them. */
  readonly accepts: HashSet.HashSet<string>;
}

export const noLosses: HashSet.HashSet<string> = HashSet.empty();

/** What a loss is of: an object (`table:users`), or a column of one. */
export const lossKey = (
  change: "drop" | "change",
  object: string,
  column: Option.Option<string> = Option.none(),
): string =>
  `${change} ${object}${Option.match(column, { onNone: () => "", onSome: (character) => `/${character}` })}`;

interface Entry {
  /** The record key the declaration gives it. */
  readonly field: string;
  readonly object: Table.AnyTable | SchemaObject.SchemaObject;
  readonly kind: string;
  readonly name: string;
  readonly qualified: string;
  /** Its migrator key: `kind:name`. */
  readonly key: string;
  /** What no other object may share: tables and views share one set of names. */
  readonly identity: string;
}

const entriesOf = (objects: Objects): ReadonlyArray<Entry> =>
  Record.toEntries(objects).map(([field, object]) => {
    const own = SchemaObject.isSchemaObject(object)
      ? Option.some(SchemaObject.get(object))
      : Option.none();
    if (Table.isTable(object)) {
      const tableMeta = Table.meta(object);
      const kind = Option.match(own, { onNone: () => "table", onSome: (data) => data.kind });
      const qualified = Table.qualifiedName(object);
      return {
        field,
        object,
        kind,
        name: tableMeta.sqlName,
        qualified,
        key: SchemaObject.key(kind, tableMeta.sqlName, tableMeta.namespace),
        identity: `relation:${qualified}`,
      };
    }
    const definition = SchemaObject.get(object);
    const key = SchemaObject.key(definition.kind, definition.name, definition.namespace);
    return {
      field,
      object,
      kind: definition.kind,
      name: definition.name,
      qualified: key.slice(definition.kind.length + 1),
      key,
      identity: key,
    };
  });

/** An object of a version, or a column of one of its tables. */
interface Target {
  readonly entry: Entry;
  readonly column: Option.Option<{ readonly field: string; readonly name: string }>;
}

const columnOf = (entry: Entry, field: string) =>
  Table.isTable(entry.object)
    ? Option.map(Table.column(entry.object, field), (anyColumn) => ({
        field,
        name: anyColumn.name,
      }))
    : Option.none();

/**
 * Checks a version's changes against the version before and gives the next
 * one's objects. `label` starts every message.
 */
export const resolve = (
  label: string,
  previous: Objects,
  listed: Objects,
  changes: Changes,
): Resolved => {
  const fail = (problem: string): never => {
    throw new DeclarationError({ message: `${label}: ${problem}` });
  };
  const before = entriesOf(previous);
  const named = entriesOf(listed);

  /** The one object `name` gives, as `users`, `core.users` or `index:users_by_email`. */
  const find = (name: string): Option.Option<Entry> => {
    const colon = name.indexOf(":");
    const kind = name.slice(0, Math.max(colon, 0));
    const rest = name.slice(colon + 1);
    const found = before.filter(
      (entry) =>
        (colon < 0 ? Table.isTable(entry.object) : entry.kind === kind) &&
        (entry.qualified === rest || entry.name === rest),
    );
    if (found.length > 1)
      return fail(
        `"${name}" could be ${found.map((entry) => `"${entry.key}"`).join(" or ")}; name one of those`,
      );
    return Array.head(found);
  };
  const target = (name: string): Target =>
    Option.getOrElse(
      Option.orElse(
        Option.map(find(name), (entry): Target => ({ entry, column: Option.none() })),
        () => {
          const dot = name.lastIndexOf(".");
          return dot < 0
            ? Option.none()
            : Option.flatMap(find(name.slice(0, dot)), (entry) =>
                Option.map(columnOf(entry, name.slice(dot + 1)), (column): Target => ({
                  entry,
                  column: Option.some(column),
                })),
              );
        },
      ),
      () => fail(`the version before has no "${name}"`),
    );
  const plainTable = (name: string, { entry }: Target) =>
    entry.kind === "table" ? entry : fail(`"${name}" is of a ${entry.kind}, not a table`);

  const relisted = HashMap.fromIterable(named.map((entry) => [entry.identity, entry] as const));

  // Tables first, since a renamed table's columns are found under its new name.
  const renamed = Record.toEntries(changes.renames ?? {}).map(([from, to]) => {
    const targetResult = target(from);
    return { from, to, target: targetResult, entry: plainTable(from, targetResult) };
  });
  const tableRenames = renamed.filter((result) => Option.isNone(result.target.column));
  const nextTables = HashMap.fromIterable(
    tableRenames.map(({ from, to, entry }) => {
      const qualified = `${entry.qualified.slice(0, entry.qualified.length - entry.name.length)}${to}`;
      if (HashMap.has(relisted, entry.identity))
        return fail(`"${from}" is renamed, but the version still lists it`);
      if (before.some((value) => value.qualified === qualified && Table.isTable(value.object)))
        return fail(`"${from}" can't be renamed to "${to}", which the version before has`);
      return [
        entry.identity,
        Option.getOrElse(HashMap.get(relisted, `relation:${qualified}`), () =>
          fail(`"${from}" is renamed to "${to}", so list the table "${to}"`),
        ),
      ] as const;
    }),
  );
  /** The object in the next version, if it is still there. */
  const after = (entry: Entry): Option.Option<Entry> =>
    Option.orElse(HashMap.get(nextTables, entry.identity), () =>
      HashMap.get(relisted, entry.identity),
    );
  const nextColumn = (entry: Entry, name: string) =>
    Option.flatMap(after(entry), ({ object }) =>
      Table.isTable(object)
        ? Array.findFirst(Record.values(Table.meta(object).columns), (value) => value.name === name)
        : Option.none(),
    );

  const columnRenames = renamed.flatMap(({ from, to, entry, target: value }) =>
    Option.toArray(
      Option.map(value.column, (column) => {
        const next = Option.getOrElse(
          Option.flatMap(after(entry), (innerEntry) => columnOf(innerEntry, to)),
          () => fail(`"${from}" is renamed to "${to}", so list its table with a column "${to}"`),
        );
        if (next.name !== column.name && Option.isSome(nextColumn(entry, column.name)))
          return fail(`"${from}" is renamed, but its table still has it`);
        return { entry, from: column.name, to: next.name };
      }),
    ),
  );

  const drops = (changes.drops ?? []).map((name) => ({ name, ...target(name) }));
  const dropped = HashSet.fromIterable(
    drops.flatMap((drop) => (Option.isNone(drop.column) ? [drop.entry.identity] : [])),
  );
  /** The key a loss in the next version names the object by. */
  const keyAfter = (entry: Entry) =>
    Option.match(after(entry), { onNone: () => entry.key, onSome: (value) => value.key });
  const acceptedDrops = drops.map(({ name, entry, column }) =>
    Option.match(column, {
      onNone: () =>
        Option.isSome(after(entry))
          ? fail(`"${name}" is dropped, but the version still lists it`)
          : lossKey("drop", entry.key),
      onSome: (current) => {
        plainTable(name, { entry, column });
        if (Option.isNone(after(entry)))
          return fail(`"${name}" is dropped, so list its table without it`);
        if (Option.isSome(nextColumn(entry, current.name)))
          return fail(`"${name}" is dropped, but its table still has it`);
        return lossKey("drop", keyAfter(entry), Option.some(current.name));
      },
    }),
  );
  const acceptedChanges = (changes.lossy ?? []).map((name) => {
    const { entry, column } = target(name);
    if (Option.isNone(after(entry))) return fail(`"${name}" is lossy, so list what it changes to`);
    const columnName = Option.map(column, (current) =>
      Option.match(
        Array.findFirst(
          columnRenames,
          (columnRename) =>
            columnRename.entry.identity === entry.identity && columnRename.from === current.name,
        ),
        { onNone: () => current.name, onSome: (result) => result.to },
      ),
    );
    if (Option.exists(columnName, (character) => Option.isNone(nextColumn(entry, character))))
      return fail(`"${name}" is lossy, but its table no longer has it: name it in drops`);
    return lossKey("change", keyAfter(entry), columnName);
  });

  const kept = before.filter(
    (entry) => !HashSet.has(dropped, entry.identity) && !HashMap.has(nextTables, entry.identity),
  );
  const fields = HashMap.fromIterable(named.map((entry) => [entry.field, entry] as const));
  Array.forEach(kept, (entry) => {
    if (!HashMap.has(relisted, entry.identity) && HashMap.has(fields, entry.field))
      fail(`"${entry.field}" is already the key of ${entry.key}; drop that, or use another key`);
  });
  const replaced = HashSet.fromIterable(before.map((entry) => entry.identity));

  return {
    objects: Record.fromEntries(
      [
        // Replaced where they stood, so an unrelated object keeps its place.
        ...kept.map((entry) =>
          Option.getOrElse(HashMap.get(relisted, entry.identity), () => entry),
        ),
        ...named.filter((entry) => !HashSet.has(replaced, entry.identity)),
      ].map((entry) => [entry.field, entry.object] as const),
    ),
    renames: [
      ...columnRenames
        .filter((columnRename) => columnRename.from !== columnRename.to)
        .map((columnRename): Rename => ({
          _tag: "Column",
          table: columnRename.entry.key,
          from: columnRename.from,
          to: columnRename.to,
        })),
      ...tableRenames.map((tableRename): Rename => ({
        _tag: "Table",
        table: tableRename.entry.key,
        to: tableRename.to,
        toKey: keyAfter(tableRename.entry),
      })),
    ],
    accepts: HashSet.fromIterable([...acceptedDrops, ...acceptedChanges]),
  };
};
