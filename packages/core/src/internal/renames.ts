/**
 * Renames a named version declares, planned as SQL that keeps the rows.
 *
 * A rename changes the SQL of whatever names the table or column, so what
 * depends on it and reads differently in the next version is dropped before
 * the rename and created again by the diff after it. The snapshot in between
 * has the new names, so the diff sees no drop and add.
 */
import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { type Dialect, quoteQualified } from "../Dialect.ts";
import * as SchemaObject from "../SchemaObject.ts";
import * as Snapshot from "../Snapshot.ts";
import type { IndexDefinition } from "../TableIndex.ts";
import { definedKeys } from "./defined.ts";
import type { Rename } from "./version.ts";

export interface NamedConstraints {
  /** The names of the constraints declared on the columns, in a fixed order. */
  readonly onColumns: (table: Snapshot.TableSnapshot) => ReadonlyArray<string>;
  readonly rename: (table: Snapshot.TableSnapshot, from: string, to: string) => string;
}

export interface RenamePlan {
  /** The state before, without the objects to create again after the renames. */
  readonly without: Snapshot.Snapshot;
  /** `without`, renamed: the state the rest of the version starts from. */
  readonly renamed: Snapshot.Snapshot;
  readonly statements: ReadonlyArray<string>;
}

const tableKey = (r: { readonly table: string; readonly namespace?: string }) =>
  SchemaObject.key("table", r.table, r.namespace);

const isIndex = (
  o: Snapshot.ObjectSnapshot,
): o is Snapshot.ObjectSnapshot & { readonly definition: IndexDefinition } => o.kind === "index";

const mapColumns = (
  t: Snapshot.TableSnapshot,
  f: (c: Snapshot.ColumnSnapshot) => Snapshot.ColumnSnapshot,
): Snapshot.TableSnapshot => ({
  ...t,
  definition: { ...t.definition, columns: t.definition.columns.map(f) },
});

const mapConstraints = (
  t: Snapshot.TableSnapshot,
  f: (c: Snapshot.ConstraintSnapshot) => Snapshot.ConstraintSnapshot,
): Snapshot.TableSnapshot =>
  t.definition.constraints === undefined
    ? t
    : { ...t, definition: { ...t.definition, constraints: t.definition.constraints.map(f) } };

/** `o`, with a column of its own table renamed: in a table's definition, or an index's. */
const renameOwnColumn = (
  dialect: Dialect,
  o: Snapshot.ObjectSnapshot,
  from: string,
  to: string,
): Snapshot.ObjectSnapshot => {
  const name = (n: string) => (n === from ? to : n);
  // These expressions are over one table, which they leave out.
  const inSql = (s: string) => s.replaceAll(dialect.quote(from), () => dialect.quote(to));
  if (Snapshot.isTable(o)) {
    const columns = mapColumns(o, (c) => ({
      ...c,
      name: name(c.name),
      ...definedKeys({
        generated: c.generated && { ...c.generated, expression: inSql(c.generated.expression) },
      }),
    }));
    return mapConstraints(columns, (c) =>
      c.type === "check"
        ? { ...c, expression: inSql(c.expression) }
        : c.type === "exclude"
          ? {
              ...c,
              elements: c.elements.map((e) => ({ ...e, expression: inSql(e.expression) })),
              ...definedKeys({ where: c.where === undefined ? undefined : inSql(c.where) }),
            }
          : { ...c, columns: c.columns.map(name) },
    );
  }
  if (!isIndex(o)) return o;
  const d = o.definition;
  return {
    ...o,
    definition: {
      ...d,
      on: d.on.map(inSql),
      ...definedKeys({
        where: d.where === undefined ? undefined : inSql(d.where),
        include: d.include?.map(inSql),
      }),
    },
  };
};

/** One rename, in every object that names the table or column. */
const applyRename =
  (dialect: Dialect, rename: Rename) =>
  (o: Snapshot.ObjectSnapshot): Snapshot.ObjectSnapshot => {
    const indexed = isIndex(o) && tableKey(o.definition) === rename.table;
    if (Predicate.isTagged(rename, "Column")) {
      const own =
        Snapshot.keyOf(o) === rename.table || indexed
          ? renameOwnColumn(dialect, o, rename.from, rename.to)
          : o;
      if (!Snapshot.isTable(own)) return own;
      const name = (n: string) => (n === rename.from ? rename.to : n);
      return mapConstraints(
        mapColumns(own, (c) =>
          c.references !== undefined && tableKey(c.references) === rename.table
            ? { ...c, references: { ...c.references, column: name(c.references.column) } }
            : c,
        ),
        (c) =>
          c.type === "foreignKey" && tableKey(c.references) === rename.table
            ? { ...c, references: { ...c.references, columns: c.references.columns.map(name) } }
            : c,
      );
    }
    const renamedKey = rename.toKey;
    const dependsOn = o.dependsOn.map((k) => (k === rename.table ? renamedKey : k));
    if (isIndex(o) && indexed)
      return { ...o, dependsOn, definition: { ...o.definition, table: rename.to } };
    if (!Snapshot.isTable(o)) return { ...o, dependsOn };
    const moved: Snapshot.TableSnapshot = {
      ...o,
      dependsOn,
      name: Snapshot.keyOf(o) === rename.table ? rename.to : o.name,
    };
    return mapConstraints(
      mapColumns(moved, (c) =>
        c.references !== undefined && tableKey(c.references) === rename.table
          ? { ...c, references: { ...c.references, table: rename.to } }
          : c,
      ),
      (c) =>
        c.type === "foreignKey" && tableKey(c.references) === rename.table
          ? { ...c, references: { ...c.references, table: rename.to } }
          : c,
    );
  };

/** Everything `keys` depend on, themselves included. */
const dependencies = (snapshot: Snapshot.Snapshot, keys: ReadonlyArray<string>) => {
  const objects = Snapshot.byKey(snapshot);
  const seen = MutableHashSet.empty<string>();
  const visit = (key: string): void => {
    if (MutableHashSet.has(seen, key)) return;
    MutableHashSet.add(seen, key);
    Option.map(HashMap.get(objects, key), (o) => o.dependsOn.forEach(visit));
  };
  keys.forEach(visit);
  return seen;
};

/** The constraint renames that give a renamed table's constraints the names `after` has. */
const constraintRenames = (
  named: NamedConstraints,
  before: Snapshot.TableSnapshot,
  renamed: Snapshot.TableSnapshot,
  after: Snapshot.TableSnapshot,
) => {
  const onColumns = Array.zip(named.onColumns(before), named.onColumns(renamed));
  const declared = after.definition.constraints ?? [];
  const held = renamed.definition.constraints ?? [];
  // A table-level constraint is stored with its name, which may be derived from the old names.
  const own = held.flatMap((c) => {
    if (declared.some((n) => n.name === c.name)) return [];
    const next = Array.findFirst(
      declared,
      (n) => Equal.equals({ ...c, name: n.name }, n) && !held.some((h) => h.name === n.name),
    );
    return Option.toArray(Option.map(next, (n) => [c.name, n.name] as const));
  });
  const names = HashMap.fromIterable(own);
  return {
    table: mapConstraints(renamed, (c) => ({
      ...c,
      name: Option.getOrElse(HashMap.get(names, c.name), () => c.name),
    })),
    statements: [...onColumns, ...own]
      .filter(([from, to]) => from !== to)
      .map(([from, to]) => named.rename(renamed, from, to)),
  };
};

/** Plans `renames` on a database at `before`, on its way to `after`. */
export const planRenames = (
  dialect: Dialect,
  named: Option.Option<NamedConstraints>,
  before: Snapshot.Snapshot,
  after: Snapshot.Snapshot,
  renames: ReadonlyArray<Rename>,
): RenamePlan => {
  if (Array.isReadonlyArrayEmpty(renames))
    return { without: before, renamed: before, statements: [] };
  const transform = (o: Snapshot.ObjectSnapshot) =>
    renames.reduce((object, rename) => applyRename(dialect, rename)(object), o);
  const next = Snapshot.byKey(after);
  const targets = HashSet.fromIterable(renames.map((r) => r.table));
  // What a table needs (a type, a default's function) can't be dropped under it.
  const underTables = dependencies(
    before,
    before.objects.filter(Snapshot.isTable).map(Snapshot.keyOf),
  );
  const touched = MutableHashSet.fromIterable(targets);
  const recreated = MutableHashSet.empty<string>();
  // Dependencies come first, so one pass finds every dependent.
  Array.forEach(before.objects, (o) => {
    const key = Snapshot.keyOf(o);
    if (Snapshot.isTable(o) || !o.dependsOn.some((d) => MutableHashSet.has(touched, d))) return;
    MutableHashSet.add(touched, key);
    const moved = transform(o);
    const same = Option.exists(
      HashMap.get(next, key),
      (n) =>
        Equal.equals(moved.definition, n.definition) && Equal.equals(moved.dependsOn, n.dependsOn),
    );
    if (
      !MutableHashSet.has(underTables, key) &&
      (!same || o.dependsOn.some((d) => MutableHashSet.has(recreated, d)))
    )
      MutableHashSet.add(recreated, key);
  });
  const without: Snapshot.Snapshot = {
    ...before,
    objects: before.objects.filter((o) => !MutableHashSet.has(recreated, Snapshot.keyOf(o))),
  };

  const quoteTable = (o: Snapshot.ObjectSnapshot) =>
    quoteQualified(dialect, Option.fromUndefinedOr(o.namespace), o.name);
  const old = Snapshot.byKey(before);
  const statements: globalThis.Array<string> = renames.flatMap((r) =>
    Option.toArray(
      Option.map(HashMap.get(old, r.table), (o) =>
        Predicate.isTagged(r, "Column")
          ? `ALTER TABLE ${quoteTable(o)} RENAME COLUMN ${dialect.quote(r.from)} TO ${dialect.quote(r.to)}`
          : `ALTER TABLE ${quoteTable(o)} RENAME TO ${dialect.quote(r.to)}`,
      ),
    ),
  );
  const objects = without.objects.map((o) => {
    const moved = transform(o);
    const declared = HashMap.get(next, Snapshot.keyOf(moved));
    if (
      !HashSet.has(targets, Snapshot.keyOf(o)) ||
      Option.isNone(named) ||
      Option.isNone(declared) ||
      !Snapshot.isTable(o) ||
      !Snapshot.isTable(moved) ||
      !Snapshot.isTable(declared.value)
    )
      return moved;
    const constraints = constraintRenames(named.value, o, moved, declared.value);
    statements.push(...constraints.statements);
    return constraints.table;
  });
  return { without, renamed: { ...before, objects }, statements };
};
