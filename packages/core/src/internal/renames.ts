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

const tableKey = (result: { readonly table: string; readonly namespace?: string }) =>
  SchemaObject.key("table", result.table, result.namespace);

const isIndex = (
  objectSnapshot: Snapshot.ObjectSnapshot,
): objectSnapshot is Snapshot.ObjectSnapshot & { readonly definition: IndexDefinition } =>
  objectSnapshot.kind === "index";

const mapColumns = (
  tableSnapshot: Snapshot.TableSnapshot,
  transform: (c: Snapshot.ColumnSnapshot) => Snapshot.ColumnSnapshot,
): Snapshot.TableSnapshot => ({
  ...tableSnapshot,
  definition: {
    ...tableSnapshot.definition,
    columns: tableSnapshot.definition.columns.map(transform),
  },
});

const mapConstraints = (
  tableSnapshot: Snapshot.TableSnapshot,
  transform: (c: Snapshot.ConstraintSnapshot) => Snapshot.ConstraintSnapshot,
): Snapshot.TableSnapshot =>
  tableSnapshot.definition.constraints === undefined
    ? tableSnapshot
    : {
        ...tableSnapshot,
        definition: {
          ...tableSnapshot.definition,
          constraints: tableSnapshot.definition.constraints.map(transform),
        },
      };

/** `o`, with a column of its own table renamed: in a table's definition, or an index's. */
const renameOwnColumn = (
  dialect: Dialect,
  objectSnapshot: Snapshot.ObjectSnapshot,
  from: string,
  to: string,
): Snapshot.ObjectSnapshot => {
  const name = (text: string) => (text === from ? to : text);
  // These expressions are over one table, which they leave out.
  const inSql = (text: string) => text.replaceAll(dialect.quote(from), () => dialect.quote(to));
  if (Snapshot.isTable(objectSnapshot)) {
    const columns = mapColumns(objectSnapshot, (columnSnapshot) => ({
      ...columnSnapshot,
      name: name(columnSnapshot.name),
      ...definedKeys({
        generated: columnSnapshot.generated && {
          ...columnSnapshot.generated,
          expression: inSql(columnSnapshot.generated.expression),
        },
      }),
    }));
    return mapConstraints(columns, (constraintSnapshot) =>
      constraintSnapshot.type === "check"
        ? { ...constraintSnapshot, expression: inSql(constraintSnapshot.expression) }
        : constraintSnapshot.type === "exclude"
          ? {
              ...constraintSnapshot,
              elements: constraintSnapshot.elements.map((element) => ({
                ...element,
                expression: inSql(element.expression),
              })),
              ...definedKeys({
                where:
                  constraintSnapshot.where === undefined
                    ? undefined
                    : inSql(constraintSnapshot.where),
              }),
            }
          : { ...constraintSnapshot, columns: constraintSnapshot.columns.map(name) },
    );
  }
  if (!isIndex(objectSnapshot)) return objectSnapshot;
  const definition = objectSnapshot.definition;
  return {
    ...objectSnapshot,
    definition: {
      ...definition,
      on: definition.on.map(inSql),
      ...definedKeys({
        where: definition.where === undefined ? undefined : inSql(definition.where),
        include: definition.include?.map(inSql),
      }),
    },
  };
};

/** One rename, in every object that names the table or column. */
const applyRename =
  (dialect: Dialect, rename: Rename) =>
  (objectSnapshot: Snapshot.ObjectSnapshot): Snapshot.ObjectSnapshot => {
    const indexed = isIndex(objectSnapshot) && tableKey(objectSnapshot.definition) === rename.table;
    if (Predicate.isTagged(rename, "Column")) {
      const own =
        Snapshot.keyOf(objectSnapshot) === rename.table || indexed
          ? renameOwnColumn(dialect, objectSnapshot, rename.from, rename.to)
          : objectSnapshot;
      if (!Snapshot.isTable(own)) return own;
      const name = (text: string) => (text === rename.from ? rename.to : text);
      return mapConstraints(
        mapColumns(own, (columnSnapshot) =>
          columnSnapshot.references !== undefined &&
          tableKey(columnSnapshot.references) === rename.table
            ? {
                ...columnSnapshot,
                references: {
                  ...columnSnapshot.references,
                  column: name(columnSnapshot.references.column),
                },
              }
            : columnSnapshot,
        ),
        (constraintSnapshot) =>
          constraintSnapshot.type === "foreignKey" &&
          tableKey(constraintSnapshot.references) === rename.table
            ? {
                ...constraintSnapshot,
                references: {
                  ...constraintSnapshot.references,
                  columns: constraintSnapshot.references.columns.map(name),
                },
              }
            : constraintSnapshot,
      );
    }
    const renamedKey = rename.toKey;
    const dependsOn = objectSnapshot.dependsOn.map((key) =>
      key === rename.table ? renamedKey : key,
    );
    if (isIndex(objectSnapshot) && indexed)
      return {
        ...objectSnapshot,
        dependsOn,
        definition: { ...objectSnapshot.definition, table: rename.to },
      };
    if (!Snapshot.isTable(objectSnapshot)) return { ...objectSnapshot, dependsOn };
    const moved: Snapshot.TableSnapshot = {
      ...objectSnapshot,
      dependsOn,
      name: Snapshot.keyOf(objectSnapshot) === rename.table ? rename.to : objectSnapshot.name,
    };
    return mapConstraints(
      mapColumns(moved, (columnSnapshot) =>
        columnSnapshot.references !== undefined &&
        tableKey(columnSnapshot.references) === rename.table
          ? { ...columnSnapshot, references: { ...columnSnapshot.references, table: rename.to } }
          : columnSnapshot,
      ),
      (constraintSnapshot) =>
        constraintSnapshot.type === "foreignKey" &&
        tableKey(constraintSnapshot.references) === rename.table
          ? {
              ...constraintSnapshot,
              references: { ...constraintSnapshot.references, table: rename.to },
            }
          : constraintSnapshot,
    );
  };

/** Everything `keys` depend on, themselves included. */
const dependencies = (snapshot: Snapshot.Snapshot, keys: ReadonlyArray<string>) => {
  const objects = Snapshot.byKey(snapshot);
  const seen = MutableHashSet.empty<string>();
  const visit = (key: string): void => {
    if (MutableHashSet.has(seen, key)) return;
    MutableHashSet.add(seen, key);
    Option.map(HashMap.get(objects, key), (objectSnapshot) =>
      objectSnapshot.dependsOn.forEach(visit),
    );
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
  const own = held.flatMap((constraintSnapshot) => {
    if (declared.some((node) => node.name === constraintSnapshot.name)) return [];
    const next = Array.findFirst(
      declared,
      (node) =>
        Equal.equals({ ...constraintSnapshot, name: node.name }, node) &&
        !held.some((h) => h.name === node.name),
    );
    return Option.toArray(
      Option.map(next, (node) => [constraintSnapshot.name, node.name] as const),
    );
  });
  const names = HashMap.fromIterable(own);
  return {
    table: mapConstraints(renamed, (constraintSnapshot) => ({
      ...constraintSnapshot,
      name: Option.getOrElse(
        HashMap.get(names, constraintSnapshot.name),
        () => constraintSnapshot.name,
      ),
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
  const transform = (objectSnapshot: Snapshot.ObjectSnapshot) =>
    renames.reduce((object, rename) => applyRename(dialect, rename)(object), objectSnapshot);
  const next = Snapshot.byKey(after);
  const targets = HashSet.fromIterable(renames.map((rename) => rename.table));
  // What a table needs (a type, a default's function) can't be dropped under it.
  const underTables = dependencies(
    before,
    before.objects.filter(Snapshot.isTable).map(Snapshot.keyOf),
  );
  const touched = MutableHashSet.fromIterable(targets);
  const recreated = MutableHashSet.empty<string>();
  // Dependencies come first, so one pass finds every dependent.
  Array.forEach(before.objects, (objectSnapshot) => {
    const key = Snapshot.keyOf(objectSnapshot);
    if (
      Snapshot.isTable(objectSnapshot) ||
      !objectSnapshot.dependsOn.some((digits) => MutableHashSet.has(touched, digits))
    )
      return;
    MutableHashSet.add(touched, key);
    const moved = transform(objectSnapshot);
    const same = Option.exists(
      HashMap.get(next, key),
      (node) =>
        Equal.equals(moved.definition, node.definition) &&
        Equal.equals(moved.dependsOn, node.dependsOn),
    );
    if (
      !MutableHashSet.has(underTables, key) &&
      (!same || objectSnapshot.dependsOn.some((digits) => MutableHashSet.has(recreated, digits)))
    )
      MutableHashSet.add(recreated, key);
  });
  const without: Snapshot.Snapshot = {
    ...before,
    objects: before.objects.filter(
      (objectSnapshot) => !MutableHashSet.has(recreated, Snapshot.keyOf(objectSnapshot)),
    ),
  };

  const quoteTable = (objectSnapshot: Snapshot.ObjectSnapshot) =>
    quoteQualified(dialect, Option.fromUndefinedOr(objectSnapshot.namespace), objectSnapshot.name);
  const old = Snapshot.byKey(before);
  const statements: globalThis.Array<string> = renames.flatMap((rename) =>
    Option.toArray(
      Option.map(HashMap.get(old, rename.table), (objectSnapshot) =>
        Predicate.isTagged(rename, "Column")
          ? `ALTER TABLE ${quoteTable(objectSnapshot)} RENAME COLUMN ${dialect.quote(rename.from)} TO ${dialect.quote(rename.to)}`
          : `ALTER TABLE ${quoteTable(objectSnapshot)} RENAME TO ${dialect.quote(rename.to)}`,
      ),
    ),
  );
  const objects = without.objects.map((objectSnapshot) => {
    const moved = transform(objectSnapshot);
    const declared = HashMap.get(next, Snapshot.keyOf(moved));
    if (
      !HashSet.has(targets, Snapshot.keyOf(objectSnapshot)) ||
      Option.isNone(named) ||
      Option.isNone(declared) ||
      !Snapshot.isTable(objectSnapshot) ||
      !Snapshot.isTable(moved) ||
      !Snapshot.isTable(declared.value)
    )
      return moved;
    const constraints = constraintRenames(named.value, objectSnapshot, moved, declared.value);
    statements.push(...constraints.statements);
    return constraints.table;
  });
  return { without, renamed: { ...before, objects }, statements };
};
