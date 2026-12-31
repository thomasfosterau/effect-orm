/**
 * Schema snapshots and diffs, the dialect-neutral half of migrations.
 *
 * A snapshot is plain JSON describing every object a declared database
 * holds (tables, views, indexes, types, functions, triggers...) as the
 * database sees it: SQL names, SQL types, encoded defaults, rendered SQL.
 * Migrators store the snapshot they last applied, diff it against the
 * current declaration and render the changes for their dialect.
 */
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import type { UnknownFields } from "./internal/row.ts";
import { DeclarationError } from "./DeclarationError.ts";
import { definedKeys } from "./internal/defined.ts";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Schema from "effect/Schema";
import * as Constraint from "./Constraint.ts";
import type * as Database from "./Database.ts";
import { Compiler, type Dialect, qualifiedName } from "./Dialect.ts";
import type { SequenceOptions } from "./Column.ts";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";
import { isView } from "./View.ts";
import { encoderFor } from "./Expr.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Match from "effect/Match";

export type ObjectSnapshot = SchemaObject.ObjectSnapshot;
export type ConstraintSnapshot = Constraint.ConstraintSnapshot;

/**
 * Snapshots are stored as JSON, which has no `bigint`. A `bigint` default (an
 * int8 column's) is kept as a number when that is exact, and as its decimal
 * string otherwise; both render as the same SQL default.
 */
const jsonSafe = (value: unknown): unknown =>
  !Predicate.isBigInt(value)
    ? value
    : Number.isSafeInteger(Number(value))
      ? Number(value)
      : value.toString();

export interface ColumnSnapshot {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly autoIncrement: boolean;
  /**
   * A Postgres identity column declared with `identity(...)`: its kind and
   * its sequence's options, as strings. Left out otherwise.
   */
  readonly identity?: IdentitySnapshot;
  /** The column's collation, as SQL. Left out for the default. */
  readonly collation?: string;
  /** The column's comment. Left out when it has none. */
  readonly comment?: string;
  readonly unique: boolean;
  /** A constant default, already encoded for the database. */
  readonly default?: { readonly value: unknown };
  /** A SQL expression default. */
  readonly defaultSql?: string;
  /** A generated column's expression, as SQL. */
  readonly generated?: { readonly expression: string; readonly mode: "stored" | "virtual" };
  readonly references?: {
    readonly table: string;
    /** The referenced table's Postgres schema, if not the default one. */
    readonly namespace?: string;
    readonly column: string;
    /** Only set when declared: otherwise the default name and `NO ACTION`. */
    readonly name?: string;
    readonly onDelete?: Constraint.ReferentialAction;
    readonly onUpdate?: Constraint.ReferentialAction;
  };
}

export interface SequenceOptionsSnapshot {
  readonly increment?: string;
  readonly minValue?: string;
  readonly maxValue?: string;
  readonly start?: string;
  readonly cache?: string;
  readonly cycle?: boolean;
}

export interface IdentitySnapshot extends SequenceOptionsSnapshot {
  readonly always: boolean;
}

/** Sequence options as plain JSON: numbers as strings, unset ones left out. */
export const sequenceOptions = (options: SequenceOptions): SequenceOptionsSnapshot => {
  const out: globalThis.Record<string, string | boolean> = {};
  Array.forEach(["increment", "minValue", "maxValue", "start", "cache"] as const, (key) => {
    const value = options[key];
    if (value !== undefined) out[key] = String(value);
  });
  if (options.cycle !== undefined) out.cycle = options.cycle;
  return out;
};

export interface TableDefinition {
  readonly columns: ReadonlyArray<ColumnSnapshot>;
  /** Table-level constraints. Left out when there are none. */
  readonly constraints?: ReadonlyArray<ConstraintSnapshot>;
  /** The dialect's table options (`Table.TableMeta.options`). Left out when there are none. */
  readonly options?: UnknownFields;
}

export interface TableSnapshot extends ObjectSnapshot {
  readonly kind: "table";
  readonly definition: TableDefinition;
}

export interface Snapshot {
  readonly version: 2;
  /** In dependency order: every object comes after the objects it depends on. */
  readonly objects: ReadonlyArray<ObjectSnapshot>;
}

export const empty: Snapshot = { version: 2, objects: [] };

export const keyOf = (objectSnapshot: ObjectSnapshot): string =>
  SchemaObject.key(objectSnapshot.kind, objectSnapshot.name, objectSnapshot.namespace);

/** @internal A snapshot's objects by key. */
export const byKey = (snapshot: Snapshot): HashMap.HashMap<string, ObjectSnapshot> =>
  HashMap.fromIterable(
    snapshot.objects.map((objectSnapshot) => [keyOf(objectSnapshot), objectSnapshot] as const),
  );

/** The kind of the objects that stand for Postgres schemas (namespaces). */
export const namespaceKind = "schema";

export const isTable = (objectSnapshot: ObjectSnapshot): objectSnapshot is TableSnapshot =>
  objectSnapshot.kind === "table";

// ---------------------------------------------------------------------------
// From a declaration
// ---------------------------------------------------------------------------

const generatedSql = (
  generated: NonNullable<Table.AnyColumn["config"]["generated"]>,
  dialect: Dialect,
): string => {
  const expression = Predicate.isFunction(generated.expression)
    ? generated.expression()
    : generated.expression;
  return Predicate.isString(expression)
    ? expression
    : new Compiler(dialect, true).node(expression.node, false);
};

const columnSnapshot = (col: Table.AnyColumn, dialect: Dialect): ColumnSnapshot => {
  const cfg = col.config;
  const ref = cfg.references?.();
  return {
    name: col.name,
    type: cfg.sqlType,
    notNull: cfg.notNull,
    primaryKey: cfg.primaryKey,
    autoIncrement: cfg.autoIncrement,
    ...definedKeys({
      identity: cfg.identity
        ? { always: cfg.identity.always === true, ...sequenceOptions(cfg.identity) }
        : undefined,
    }),
    ...definedKeys({ collation: cfg.collation, comment: cfg.comment }),
    unique: cfg.unique,
    ...definedKeys({
      default: cfg.defaultValue
        ? {
            value: jsonSafe(
              Schema.encodeUnknownSync(encoderFor(col.schema, cfg.defaultValue.value))(
                cfg.defaultValue.value,
              ),
            ),
          }
        : undefined,
    }),
    ...definedKeys({
      defaultSql: cfg.defaultSql,
      references: ref ? referenceSnapshot(ref, cfg.referenceOptions) : undefined,
    }),
    ...definedKeys({
      generated: cfg.generated
        ? {
            expression: generatedSql(cfg.generated, dialect),
            mode: cfg.generated.mode,
          }
        : undefined,
    }),
  };
};

const referenceSnapshot = (
  ref: { readonly table: string; readonly namespace?: string; readonly name: string },
  options: Table.AnyColumn["config"]["referenceOptions"],
): NonNullable<ColumnSnapshot["references"]> => ({
  table: ref.table,
  ...definedKeys({ namespace: ref.namespace }),
  column: ref.name,
  ...definedKeys({
    name: options?.name,
    onDelete: options?.onDelete ? options.onDelete : undefined,
    onUpdate: options?.onUpdate ? options.onUpdate : undefined,
  }),
});

/** The table's primary key columns: a table-level constraint's, or those marked on columns. */
export const primaryKeyOf = (
  table: TableSnapshot,
): Option.Option<{
  readonly name: Option.Option<string>;
  readonly columns: ReadonlyArray<string>;
}> => {
  const pk = table.definition.constraints?.find((constraint) => constraint.type === "primaryKey");
  if (pk) return Option.some({ name: Option.some(pk.name), columns: pk.columns });
  const columns = table.definition.columns
    .filter((column) => column.primaryKey)
    .map((column) => column.name);
  return Array.isReadonlyArrayNonEmpty(columns)
    ? Option.some({ name: Option.none(), columns })
    : Option.none();
};

/** Snapshot a declaration, rendering SQL (views, index expressions) for `dialect`. */
export const fromDatabase = (database: Database.AnyDatabase, dialect: Dialect): Snapshot => {
  const objects = Record.values(database.objects);
  const relations = MutableHashMap.empty<string, string>();
  Array.forEach(objects, (declarable) => {
    if (Table.isTable(declarable)) {
      const tableMeta = Table.meta(declarable);
      MutableHashMap.set(
        relations,
        Table.qualifiedName(declarable),
        SchemaObject.key(
          SchemaObject.isSchemaObject(declarable) ? SchemaObject.get(declarable).kind : "table",
          tableMeta.sqlName,
          tableMeta.namespace,
        ),
      );
    }
  });
  const relationKey = (name: string) =>
    Option.getOrElse(MutableHashMap.get(relations, name), () => `table:${name}`);
  // Schema objects referenced while snapshotting (a column's enum type, a
  // trigger's function) that may not be declared on the database themselves.
  const referenced = MutableHashMap.empty<string, SchemaObject.SchemaObject>();
  const objectKey = (options: WeakKey): string => {
    if (Table.isTable(options)) return relationKey(Table.qualifiedName(options));
    if (SchemaObject.isSchemaObject(options)) {
      const definition = SchemaObject.get(options);
      const key = SchemaObject.key(definition.kind, definition.name, definition.namespace);
      if (!MutableHashMap.has(referenced, key)) MutableHashMap.set(referenced, key, options);
      return key;
    }
    throw new DeclarationError({ message: "Not a schema object" });
  };
  const ctx: SchemaObject.SnapshotContext = { dialect, keyOf: objectKey, relationKey };

  const snapshots = objects.map((declarable): ObjectSnapshot => {
    // Views, and tables of another kind (SQLite virtual tables), snapshot themselves.
    if (isView(declarable) || SchemaObject.isSchemaObject(declarable))
      return SchemaObject.snapshot(declarable, ctx);
    if (Table.isTable(declarable)) {
      const tableMeta = Table.meta(declarable);
      const cols = Record.values(tableMeta.columns);
      const constraints = Table.constraints(declarable).map((constraint) =>
        Constraint.snapshot(constraint, tableMeta.name, tableMeta.sqlName, dialect),
      );
      const names = MutableHashSet.empty<string>();
      Array.forEach(constraints, (constraint) => {
        if (MutableHashSet.has(names, constraint.name))
          throw new DeclarationError({
            message: `Table ${tableMeta.sqlName}: two constraints named ${constraint.name}`,
          });
        MutableHashSet.add(names, constraint.name);
      });
      if (
        constraints.some((constraint) => constraint.type === "primaryKey") &&
        cols.some((col) => col.config.primaryKey)
      ) {
        throw new DeclarationError({
          message: `Table ${tableMeta.sqlName} declares a primary key constraint and a .primaryKey() column; use one`,
        });
      }
      const self = Table.qualifiedName(declarable);
      const deps = MutableHashSet.empty<string>();
      const dependOn = (table: string, namespace?: string) => {
        const name = qualifiedName(Option.fromUndefinedOr(namespace), table);
        if (name !== self) MutableHashSet.add(deps, relationKey(name));
      };
      Array.forEach(cols, (col) => {
        const ref = col.config.references?.();
        if (ref) dependOn(ref.table, ref.namespace);
        Array.forEach(col.config.dependsOn, (data) => {
          MutableHashSet.add(deps, objectKey(data));
        });
      });
      Array.forEach(tableMeta.dependsOn ?? [], (data) => {
        MutableHashSet.add(deps, objectKey(data));
      });
      Array.forEach(constraints, (constraint) => {
        if (constraint.type === "foreignKey")
          dependOn(constraint.references.table, constraint.references.namespace);
      });
      return {
        kind: "table",
        name: tableMeta.sqlName,
        ...definedKeys({ namespace: tableMeta.namespace }),
        dependsOn: [...deps],
        definition: {
          columns: cols.map((col) => columnSnapshot(col, dialect)),
          ...definedKeys({
            constraints: Array.isReadonlyArrayNonEmpty(constraints) ? constraints : undefined,
          }),
          ...definedKeys({
            options:
              tableMeta.options !== undefined &&
              Array.isReadonlyArrayNonEmpty(Record.keys(tableMeta.options))
                ? tableMeta.options
                : undefined,
          }),
        } satisfies TableDefinition,
        ...definedKeys({ comment: tableMeta.comment }),
      };
    }
    return SchemaObject.snapshot(declarable, ctx);
  });

  // Include referenced objects that are not declared on their own, and
  // whatever those reference in turn.
  const known = MutableHashSet.fromIterable(snapshots.map(keyOf));
  Array.forEach(referenced, ([key, schemaObject]) => {
    if (MutableHashSet.has(known, key)) return;
    MutableHashSet.add(known, key);
    snapshots.push(SchemaObject.snapshot(schemaObject, ctx));
  });
  return { version: 2, objects: sortByDependency(withNamespaces(snapshots)) };
};

/**
 * Objects in a namespace depend on it, and a namespace something uses is
 * created even when it is not declared itself.
 */
const withNamespaces = (
  snapshots: ReadonlyArray<ObjectSnapshot>,
): ReadonlyArray<ObjectSnapshot> => {
  const known = MutableHashSet.fromIterable(snapshots.map(keyOf));
  const out: globalThis.Array<ObjectSnapshot> = [];
  Array.forEach(snapshots, (snapshot) => {
    if (snapshot.namespace === undefined) {
      out.push(snapshot);
      return;
    }
    const key = SchemaObject.key(namespaceKind, snapshot.namespace);
    if (!MutableHashSet.has(known, key)) {
      MutableHashSet.add(known, key);
      out.push({ kind: namespaceKind, name: snapshot.namespace, dependsOn: [], definition: {} });
    }
    out.push(
      snapshot.dependsOn.includes(key)
        ? snapshot
        : { ...snapshot, dependsOn: [...snapshot.dependsOn, key] },
    );
  });
  return out;
};

/** Topological order; ties keep declaration order. Cycles are left to the database. */
export const sortByDependency = (
  objects: ReadonlyArray<ObjectSnapshot>,
): ReadonlyArray<ObjectSnapshot> => {
  const known = HashMap.fromIterable(
    objects.map((objectSnapshot) => [keyOf(objectSnapshot), objectSnapshot] as const),
  );
  const out: globalThis.Array<ObjectSnapshot> = [];
  const seen = MutableHashSet.empty<string>();
  const visit = (objectSnapshot: ObjectSnapshot) => {
    const keyOfText = keyOf(objectSnapshot);
    if (MutableHashSet.has(seen, keyOfText)) return;
    MutableHashSet.add(seen, keyOfText);
    Array.forEach(objectSnapshot.dependsOn, (digits) => {
      Option.map(HashMap.get(known, digits), visit);
    });
    out.push(objectSnapshot);
  };
  objects.forEach(visit);
  return out;
};

const relaxed = (current: ColumnSnapshot): ColumnSnapshot =>
  current.notNull && !current.primaryKey ? { ...current, notNull: false } : current;
/**
 * Whether the database fills the column when an insert leaves it out.
 *
 * @internal
 */
export const fillable = (current: ColumnSnapshot) =>
  current.default !== undefined ||
  current.defaultSql !== undefined ||
  current.generated !== undefined ||
  current.identity !== undefined ||
  current.autoIncrement;

/**
 * The shape a database takes while a version step runs: everything of
 * `after` added, nothing of `before` removed or changed yet. A new column
 * that `after` makes `NOT NULL` without a default is nullable here, so the
 * step can fill it. Constraints, column changes and other objects keep
 * `before`'s form until the step is done.
 */
export const expand = (before: Snapshot, after: Snapshot): Snapshot => {
  const old = byKey(before);
  const kept = HashSet.fromIterable(after.objects.map(keyOf));
  const objects = after.objects.map((objectSnapshot): ObjectSnapshot => {
    const found = HashMap.get(old, keyOf(objectSnapshot));
    if (Option.isNone(found)) return objectSnapshot;
    const prior = found.value;
    if (!isTable(objectSnapshot) || !isTable(prior)) return prior;
    const priorColumns = HashMap.fromIterable(
      prior.definition.columns.map((column) => [column.name, column] as const),
    );
    const names = HashSet.fromIterable(
      objectSnapshot.definition.columns.map((column) => column.name),
    );
    const table: TableSnapshot = {
      ...objectSnapshot,
      definition: {
        ...prior.definition,
        columns: [
          ...objectSnapshot.definition.columns.map((column) =>
            Option.getOrElse(HashMap.get(priorColumns, column.name), () =>
              fillable(column) ? column : relaxed(column),
            ),
          ),
          ...prior.definition.columns.filter((column) => !HashSet.has(names, column.name)),
        ],
      },
    };
    return table;
  });
  return {
    version: 2,
    objects: sortByDependency([
      ...objects,
      ...before.objects.filter((objectSnapshot) => !HashSet.has(kept, keyOf(objectSnapshot))),
    ]),
  };
};

/**
 * What a version changes, made to a database that is not quite at the
 * version before: `state`, with each object that differs between `before`
 * and `after` as `after` has it. On `before` itself, that is `after`.
 */
export const patch = (state: Snapshot, before: Snapshot, after: Snapshot): Snapshot => {
  const held = byKey(state);
  const old = byKey(before);
  const known = HashSet.fromIterable([...before.objects, ...after.objects].map(keyOf));
  return {
    version: 2,
    objects: sortByDependency([
      ...after.objects.flatMap((objectSnapshot) =>
        Option.exists(HashMap.get(old, keyOf(objectSnapshot)), (other) =>
          Equal.equals(other, objectSnapshot),
        )
          ? Option.toArray(HashMap.get(held, keyOf(objectSnapshot)))
          : [objectSnapshot],
      ),
      ...state.objects.filter((objectSnapshot) => !HashSet.has(known, keyOf(objectSnapshot))),
    ]),
  };
};

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

export type ColumnChange =
  | { readonly _tag: "AddColumn"; readonly column: ColumnSnapshot }
  | { readonly _tag: "DropColumn"; readonly column: ColumnSnapshot }
  | {
      readonly _tag: "AlterColumn";
      readonly before: ColumnSnapshot;
      readonly after: ColumnSnapshot;
    };

export type ConstraintChange =
  | { readonly _tag: "AddConstraint"; readonly constraint: ConstraintSnapshot }
  | { readonly _tag: "DropConstraint"; readonly constraint: ConstraintSnapshot };

export type Change =
  | { readonly _tag: "Create"; readonly object: ObjectSnapshot }
  | { readonly _tag: "Drop"; readonly object: ObjectSnapshot }
  | { readonly _tag: "Replace"; readonly before: ObjectSnapshot; readonly after: ObjectSnapshot }
  | {
      readonly _tag: "AlterTable";
      readonly before: TableSnapshot;
      readonly after: TableSnapshot;
      readonly columns: ReadonlyArray<ColumnChange>;
      readonly constraints: ReadonlyArray<ConstraintChange>;
    };

const same = (left: unknown, right: unknown) => Equal.equals(left, right);

const diffColumns = (before: TableSnapshot, after: TableSnapshot): ReadonlyArray<ColumnChange> => {
  const oldCols = HashMap.fromIterable(
    before.definition.columns.map((column) => [column.name, column] as const),
  );
  const newNames = HashSet.fromIterable(after.definition.columns.map((column) => column.name));
  const changes: globalThis.Array<ColumnChange> = [];
  Array.forEach(after.definition.columns, (column) => {
    Option.match(HashMap.get(oldCols, column.name), {
      onNone: () => changes.push({ _tag: "AddColumn", column }),
      onSome: (prev) =>
        !same(prev, column) && changes.push({ _tag: "AlterColumn", before: prev, after: column }),
    });
  });
  Array.forEach(before.definition.columns, (column) => {
    if (!HashSet.has(newNames, column.name)) changes.push({ _tag: "DropColumn", column });
  });
  return changes;
};

const byName = (cs: ReadonlyArray<ConstraintSnapshot>) =>
  HashMap.fromIterable(
    cs.map((constraintSnapshot) => [constraintSnapshot.name, constraintSnapshot] as const),
  );

/** A changed constraint is dropped and added again, matched by name. */
const diffConstraints = (
  before: TableSnapshot,
  after: TableSnapshot,
): ReadonlyArray<ConstraintChange> => {
  const old = before.definition.constraints ?? [];
  const next = after.definition.constraints ?? [];
  const oldByName = byName(old);
  const nextByName = byName(next);
  const changes: globalThis.Array<ConstraintChange> = [];
  Array.forEach(old, (constraint) => {
    if (
      !Option.exists(HashMap.get(nextByName, constraint.name), (constraintSnapshot) =>
        same(constraintSnapshot, constraint),
      )
    )
      changes.push({ _tag: "DropConstraint", constraint });
  });
  Array.forEach(next, (constraint) => {
    if (
      !Option.exists(HashMap.get(oldByName, constraint.name), (constraintSnapshot) =>
        same(constraintSnapshot, constraint),
      )
    )
      changes.push({ _tag: "AddConstraint", constraint });
  });
  return changes;
};

/**
 * The changes that turn `from` into `to`. Renames are not detected: a
 * renamed column or table shows up as a drop plus an add (and is therefore
 * destructive), which is the safe reading.
 */
export const diff = (from: Snapshot, to: Snapshot): ReadonlyArray<Change> => {
  const before = byKey(from);
  const after = HashSet.fromIterable(to.objects.map(keyOf));
  const changes: globalThis.Array<Change> = [];
  Array.forEach(to.objects, (object) => {
    const found = HashMap.get(before, keyOf(object));
    if (Option.isNone(found)) {
      changes.push({ _tag: "Create", object });
      return;
    }
    const old = found.value;
    if (isTable(old) && isTable(object)) {
      const columns = diffColumns(old, object);
      const constraints = diffConstraints(old, object);
      if (
        Array.isReadonlyArrayNonEmpty(columns) ||
        Array.isReadonlyArrayNonEmpty(constraints) ||
        !same(old.definition.options, object.definition.options) ||
        old.comment !== object.comment
      )
        changes.push({ _tag: "AlterTable", before: old, after: object, columns, constraints });
    } else if (
      !same(old.definition, object.definition) ||
      !same(old.dependsOn, object.dependsOn) ||
      old.comment !== object.comment
    ) {
      changes.push({ _tag: "Replace", before: old, after: object });
    }
  });
  Array.forEach(Array.reverse(from.objects), (object) => {
    if (!HashSet.has(after, keyOf(object))) changes.push({ _tag: "Drop", object });
  });
  return changes;
};

/** A one-line, human readable description of a change. */
export const describe = (change: Change): string => {
  return Match.valueTags(change, {
    Create: (ch) => {
      return `create ${ch.object.kind} ${ch.object.name}`;
    },
    Drop: (ch) => {
      return `drop ${ch.object.kind} ${ch.object.name}`;
    },
    Replace: (ch) => {
      return `replace ${ch.after.kind} ${ch.after.name}`;
    },
    AlterTable: (ch) => {
      const name = ch.after.name;
      return [
        ...ch.columns.map((column) =>
          Predicate.isTagged(column, "AddColumn")
            ? `add column ${name}.${column.column.name}`
            : Predicate.isTagged(column, "DropColumn")
              ? `drop column ${name}.${column.column.name}`
              : `alter column ${name}.${column.after.name}`,
        ),
        ...ch.constraints.map(
          (constraint) =>
            `${Predicate.isTagged(constraint, "AddConstraint") ? "add" : "drop"} constraint ${name}.${constraint.constraint.name}`,
        ),
      ].join(", ");
    },
  });
};

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** What a migrator records: the snapshot, and the named versions the database has run. */
export interface State extends Snapshot {
  readonly versions?: ReadonlyArray<string>;
}

/** Decodes a snapshot stored as JSON text, as migrators keep it. */
export const SnapshotFromJson: Schema.Codec<State, string> =
  // SAFETY: the struct decodes every field of `Snapshot` but an object's definition, which the
  // migrator stored from a `Snapshot`, so it has its kind's shape.
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(2),
      versions: Schema.optionalKey(Schema.Array(Schema.String)),
      objects: Schema.Array(
        Schema.Struct({
          kind: Schema.String,
          name: Schema.String,
          namespace: Schema.optionalKey(Schema.String),
          dependsOn: Schema.Array(Schema.String),
          definition: Schema.Unknown,
          comment: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ) as any;
