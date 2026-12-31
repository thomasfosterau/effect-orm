/**
 * Migrations for declared Postgres databases.
 *
 * The engine (state table, diffing, ordering, dependents) is `Migration` in
 * `@thomasfosterau/effect-orm`; this module renders Postgres DDL for:
 *
 * - tables, altered in place: `ADD COLUMN`, `DROP COLUMN`, and per column
 *   `TYPE ... USING`, `SET/DROP NOT NULL`, `SET/DROP DEFAULT`, unique and
 *   foreign key constraints, and table-level constraints (primary keys,
 *   unique, check and foreign keys), dropped and added by name. Views over a table whose columns change type or
 *   go away are dropped and recreated around the change;
 * - enum and domain types (`Type`), changed in place where Postgres allows;
 * - functions (`Function`), replaced in place when their signature stays;
 * - triggers (`Trigger`), views and indexes, and `SchemaObject.raw`;
 * - extensions (`Extension`), updated and moved in place;
 * - roles and grants (`Role`), grants revoked and granted in place.
 *
 * DDL is transactional in Postgres, so a failed migration changes nothing.
 * Concurrent migrators serialise on an advisory lock.
 */
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import * as HashMap from "effect/HashMap";
import * as Effect from "effect/Effect";
import { Dialect, Migration, Snapshot } from "@thomasfosterau/effect-orm";
import type * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import * as Catalog from "./Catalog.ts";
import * as DrizzleKit from "./DrizzleKit.ts";
import type { ExtensionDefinition } from "./Extension.ts";
import type { FunctionDefinition } from "./Function.ts";
import type { MaterializedViewDefinition } from "./MaterializedView.ts";
import { keepsValues } from "./internal/keeps-values.ts";
import * as PgCron from "./PgCron.ts";
import * as PgPartman from "./PgPartman.ts";
import * as PgSqueeze from "./PgSqueeze.ts";
import * as Role from "./Role.ts";
import * as Timescaledb from "./Timescaledb.ts";
import type { PartitionBy, PartitionOf, RowLevelSecurity } from "./Table.ts";
import * as Policy from "./Policy.ts";
import * as Aggregate from "./Aggregate.ts";
import * as Cast from "./Cast.ts";
import * as Collation from "./Collation.ts";
import * as Composite from "./Composite.ts";
import * as Operator from "./Operator.ts";
import * as EventTrigger from "./EventTrigger.ts";
import * as Publication from "./Publication.ts";
import * as Statistics from "./Statistics.ts";
import type { TriggerDefinition } from "./Trigger.ts";
import type { DomainDefinition, EnumDefinition, RangeDefinition } from "./Type.ts";
import * as Sequence from "./Sequence.ts";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as Option from "effect/Option";
import { numericLiteral } from "@thomasfosterau/effect-orm/internal/numeric";
import * as Predicate from "effect/Predicate";
import * as Match from "effect/Match";
import { constraintBody } from "@thomasfosterau/effect-orm/internal/constraintBody";

const pg = Dialect.postgres;
const quote = pg.quote;
/** An object's namespace-qualified name: `"core"."node"`. */
const qn = (options: { readonly name: string; readonly namespace?: string }) =>
  Dialect.quoteQualified(pg, Option.fromUndefinedOr(options.namespace), options.name);
const lit = pg.literal;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const defaultOf = (col: Snapshot.ColumnSnapshot): Option.Option<string> =>
  col.default ? Option.some(lit(col.default.value)) : Option.fromUndefinedOr(col.defaultSql);

/**
 * Whether a column is dropped and added back computed: its values are derived,
 * and Postgres can't change a generated column's expression in place.
 */
const recomputes = (before: Snapshot.ColumnSnapshot, after: Snapshot.ColumnSnapshot): boolean =>
  after.generated !== undefined && !Equal.equals(before.generated, after.generated);

/**
 * Whether `json`, a definition as JSON text, may use column `column`. Matches text, so it can say
 * yes for another name that contains the column's, never no for a real use.
 */
const mentions = (json: string, column: string): boolean =>
  json.toLowerCase().includes(jsonText(quote(column).slice(1, -1)).slice(1, -1).toLowerCase());

const columnList = (columns: ReadonlyArray<string>) => columns.map(quote).join(", ");

const actions = (fk: { readonly onDelete?: string; readonly onUpdate?: string }): string =>
  `${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate.toUpperCase()}` : ""}`;

/** The name of a column's foreign key: declared, or Postgres's `<table>_<column>_fkey`. */
const referenceName = (table: string, col: Snapshot.ColumnSnapshot) =>
  col.references?.name ?? `${table}_${col.name}_fkey`;

const references = (ref: NonNullable<Snapshot.ColumnSnapshot["references"]>) =>
  `REFERENCES ${Dialect.quoteQualified(pg, Option.fromUndefinedOr(ref.namespace), ref.table)}(${quote(ref.column)})${actions(ref)}`;

const sameReference = (
  left: NonNullable<Snapshot.ColumnSnapshot["references"]>,
  right: NonNullable<Snapshot.ColumnSnapshot["references"]>,
) => {
  const { name: _a, ...restA } = left;
  const { name: _b, ...restB } = right;
  return Equal.equals(restA, restB);
};

const identityClause = (identity: Snapshot.IdentitySnapshot): string => {
  const options = Sequence.optionsSql(identity);
  return `GENERATED ${identity.always ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY${options ? ` (${options})` : ""}`;
};

/** A column's identity, whether declared with `identity(...)` or `autoIncrement()`. */
const identityOf = (col: Snapshot.ColumnSnapshot): Option.Option<Snapshot.IdentitySnapshot> =>
  col.identity
    ? Option.some(col.identity)
    : col.autoIncrement
      ? Option.some({ always: false })
      : Option.none();

/** `ALTER COLUMN` statements that take a column from one identity to another. */
const alterIdentity = (
  text: string,
  character: string,
  from: Option.Option<Snapshot.IdentitySnapshot>,
  to: Option.Option<Snapshot.IdentitySnapshot>,
): ReadonlyArray<string> => {
  if (Equal.equals(from, to)) return [];
  if (Option.isNone(to)) return [`${text} ALTER COLUMN ${character} DROP IDENTITY IF EXISTS`];
  if (Option.isNone(from))
    return [`${text} ALTER COLUMN ${character} ADD ${identityClause(to.value)}`];
  const { always: firstAlways, ...next } = to.value;
  const { always: secondAlways, ...prior } = from.value;
  const out: globalThis.Array<string> = [];
  if (firstAlways !== secondAlways)
    out.push(
      `${text} ALTER COLUMN ${character} SET GENERATED ${firstAlways ? "ALWAYS" : "BY DEFAULT"}`,
    );
  const options = Sequence.optionClauses(next, prior);
  if (Array.isReadonlyArrayNonEmpty(options)) {
    out.push(
      `${text} ALTER COLUMN ${character} ${options.map((option) => `SET ${option}`).join(" ")}`,
    );
  }
  return out;
};

/** A column's ` COLLATE`; `"default"` when it goes back to the default. */
const collateClause = (col: Snapshot.ColumnSnapshot) =>
  col.collation ? ` COLLATE ${col.collation}` : ` COLLATE "default"`;

export const columnDefinition = (col: Snapshot.ColumnSnapshot): string => {
  let line = `${quote(col.name)} ${col.type}${col.collation ? ` COLLATE ${col.collation}` : ""}`;
  if (col.generated) {
    line += ` GENERATED ALWAYS AS (${col.generated.expression}) ${col.generated.mode.toUpperCase()}`;
  }
  if (col.identity) line += ` ${identityClause(col.identity)}`;
  else if (col.autoIncrement) line += " GENERATED BY DEFAULT AS IDENTITY";
  if (col.primaryKey) line += " PRIMARY KEY";
  if (col.notNull && !col.primaryKey) line += " NOT NULL";
  if (col.unique) line += " UNIQUE";
  line += Option.match(defaultOf(col), {
    onNone: () => "",
    onSome: (digits) => ` DEFAULT ${digits}`,
  });
  if (col.references) {
    if (col.references.name !== undefined) line += ` CONSTRAINT ${quote(col.references.name)}`;
    line += ` ${references(col.references)}`;
  }
  return line;
};

export const constraintDefinition = (constraintSnapshot: Snapshot.ConstraintSnapshot): string => {
  const body = constraintBody(constraintSnapshot, {
    columnList,
    unique: (unique) =>
      `UNIQUE${unique.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${columnList(unique.columns)})`,
    foreignKey: (foreignKey) =>
      `FOREIGN KEY (${columnList(foreignKey.columns)}) REFERENCES ${Dialect.quoteQualified(pg, Option.fromUndefinedOr(foreignKey.references.namespace), foreignKey.references.table)}(${columnList(foreignKey.references.columns)})${actions(foreignKey)}`,
    exclude: (exclude) =>
      `EXCLUDE USING ${exclude.using} (${exclude.elements.map((element) => `${element.expression} WITH ${element.operator}`).join(", ")})${exclude.where !== undefined ? ` WHERE (${exclude.where})` : ""}`,
  });
  if (constraintSnapshot.onConflict !== undefined) {
    return Migration.unsupported(
      `ON CONFLICT on constraint ${constraintSnapshot.name} is SQLite only`,
    );
  }
  const deferrable =
    constraintSnapshot.deferrable === undefined
      ? ""
      : ` DEFERRABLE INITIALLY ${constraintSnapshot.deferrable === "deferred" ? "DEFERRED" : "IMMEDIATE"}`;
  return `CONSTRAINT ${quote(constraintSnapshot.name)} ${body}${deferrable}`;
};

/**
 * `ADD CONSTRAINT` on a table that exists: `NOT VALID` skips checking its
 * rows (check and foreign keys only).
 */
const addConstraint = (text: string, constraintSnapshot: Snapshot.ConstraintSnapshot): string =>
  `${text} ADD ${constraintDefinition(constraintSnapshot)}${constraintSnapshot.notValid ? " NOT VALID" : ""}`;

/** The names of a column's constraints that an index backs. */
const indexedOn = (table: Snapshot.TableSnapshot, columnSnapshot: Snapshot.ColumnSnapshot) => [
  ...(columnSnapshot.primaryKey ? [`${table.name}_pkey`] : []),
  ...(columnSnapshot.unique ? [`${table.name}_${columnSnapshot.name}_key`] : []),
];

/** The names of the constraints declared on a table's columns. */
const columnConstraints = (table: Snapshot.TableSnapshot): ReadonlyArray<string> =>
  table.definition.columns.flatMap((column) => [
    ...indexedOn(table, column),
    ...(column.references ? [referenceName(table.name, column)] : []),
  ]);

/**
 * The names of a table's constraints that an index backs. Postgres keeps them
 * with its schema's tables, views and indexes, so no two may be the same.
 */
const indexedConstraints = (table: Snapshot.TableSnapshot): ReadonlyArray<string> => [
  ...table.definition.columns.flatMap((column) => indexedOn(table, column)),
  ...(table.definition.constraints ?? []).flatMap((constraintSnapshot) =>
    constraintSnapshot.type === "primaryKey" ||
    constraintSnapshot.type === "unique" ||
    constraintSnapshot.type === "exclude"
      ? [constraintSnapshot.name]
      : [],
  ),
];

/** `PARTITION BY ...` for a partitioned table (see `Table.partitionBy`), or nothing. */
const partitionClause = (table: Snapshot.TableSnapshot): string => {
  const partitionBy = tableOptions(table).partitionBy;
  return partitionBy ? ` PARTITION BY ${partitionBy.method} (${partitionBy.keys.join(", ")})` : "";
};

/** The table options the Postgres `Table` helpers store (`unlogged`, `storage`, ...). */
interface TableOptions {
  readonly unlogged?: boolean;
  readonly storage?: Readonly<globalThis.Record<string, string>>;
  readonly tablespace?: string;
  readonly inherits?: ReadonlyArray<ReadonlyArray<string>>;
  readonly partitionOf?: PartitionOf;
  readonly partitionBy?: PartitionBy;
  readonly rowLevelSecurity?: RowLevelSecurity;
}

const tableOptions = (table: Snapshot.TableSnapshot): TableOptions =>
  table.definition.options ?? {};

const qualified = (name: ReadonlyArray<string>): string => name.map(quote).join(".");

const storageList = (storage: Readonly<globalThis.Record<string, string>>): string =>
  Record.toEntries(storage)
    .map(([key, value]) => `${key} = ${value}`)
    .join(", ");

export const createTable = (table: Snapshot.TableSnapshot): string => {
  const tableOptionsResult = tableOptions(table);
  Option.map(
    Array.findFirst(["strict", "withoutRowid"], (key) => key in tableOptionsResult),
    (key) => Migration.unsupported(`Table ${table.name}: Postgres has no ${key} (a SQLite option)`),
  );
  const inherits = tableOptionsResult.inherits?.length
    ? ` INHERITS (${tableOptionsResult.inherits.map(qualified).join(", ")})`
    : "";
  const storage =
    tableOptionsResult.storage &&
    Array.isReadonlyArrayNonEmpty(Record.keys(tableOptionsResult.storage));
  const tail = `${partitionClause(table)}${storage ? ` WITH (${storageList(tableOptionsResult.storage)})` : ""}${
    tableOptionsResult.tablespace ? ` TABLESPACE ${quote(tableOptionsResult.tablespace)}` : ""
  }`;
  if (tableOptionsResult.partitionOf) {
    const keyed = table.definition.columns.filter(
      (column) => column.primaryKey || column.unique || column.references,
    );
    if (
      Array.isReadonlyArrayNonEmpty(keyed) ||
      Array.isReadonlyArrayNonEmpty(table.definition.constraints ?? []) ||
      tableOptionsResult.inherits?.length
    ) {
      return Migration.unsupported(
        `Table ${table.name}: a partition takes its keys and constraints from its parent; declare them there`,
      );
    }
    return `CREATE ${tableOptionsResult.unlogged ? "UNLOGGED " : ""}TABLE ${qn(table)} PARTITION OF ${qualified(tableOptionsResult.partitionOf.parent)} ${tableOptionsResult.partitionOf.bound}${tail}`;
  }
  return `CREATE ${tableOptionsResult.unlogged ? "UNLOGGED " : ""}TABLE ${qn(table)} (\n  ${[
    ...table.definition.columns.map(columnDefinition),
    ...(table.definition.constraints ?? []).map(constraintDefinition),
  ].join(",\n  ")}\n)${inherits}${tail}`;
};

/**
 * `DETACH PARTITION` (first) and `ATTACH PARTITION` (last) when a table's
 * partition changes.
 */
const alterPartition = (
  table: Snapshot.TableSnapshot,
  before: Option.Option<PartitionOf>,
  after: Option.Option<PartitionOf>,
): { readonly detach: ReadonlyArray<string>; readonly attach: ReadonlyArray<string> } =>
  Equal.equals(before, after)
    ? { detach: [], attach: [] }
    : {
        detach: Option.toArray(
          Option.map(
            before,
            (partitionOf) =>
              `ALTER TABLE ${qualified(partitionOf.parent)} DETACH PARTITION ${qn(table)}`,
          ),
        ),
        attach: Option.toArray(
          Option.map(
            after,
            (partitionOf) =>
              `ALTER TABLE ${qualified(partitionOf.parent)} ATTACH PARTITION ${qn(table)} ${partitionOf.bound}`,
          ),
        ),
      };

/** `SET LOGGED`, storage parameters, `SET TABLESPACE` and `INHERIT` changes. */
const alterOptions = (
  text: string,
  before: TableOptions,
  after: TableOptions,
): ReadonlyArray<string> => {
  const out: globalThis.Array<string> = [];
  if ((before.unlogged ?? false) !== (after.unlogged ?? false)) {
    out.push(`${text} SET ${after.unlogged ? "UNLOGGED" : "LOGGED"}`);
  }
  const sb = before.storage ?? {};
  const sa = after.storage ?? {};
  const set = Record.fromEntries(Record.toEntries(sa).filter(([key, value]) => sb[key] !== value));
  const reset = Record.keys(sb).filter((key) => !(key in sa));
  if (Array.isReadonlyArrayNonEmpty(Record.keys(set)))
    out.push(`${text} SET (${storageList(set)})`);
  if (Array.isReadonlyArrayNonEmpty(reset)) out.push(`${text} RESET (${reset.join(", ")})`);
  if (before.tablespace !== after.tablespace) {
    out.push(`${text} SET TABLESPACE ${quote(after.tablespace ?? "pg_default")}`);
  }
  const pb = (before.inherits ?? []).map(qualified);
  const pa = (after.inherits ?? []).map(qualified);
  Array.forEach(pb, (path) => {
    if (!pa.includes(path)) out.push(`${text} NO INHERIT ${path}`);
  });
  Array.forEach(pa, (path) => {
    if (!pb.includes(path)) out.push(`${text} INHERIT ${path}`);
  });
  return out;
};

/** `COMMENT ON COLUMN`, or clearing it. */
const columnComment = (
  table: Snapshot.TableSnapshot,
  column: string,
  text: Option.Option<string>,
): string =>
  `COMMENT ON COLUMN ${qn(table)}.${quote(column)} IS ${Option.match(text, { onNone: () => "NULL", onSome: pg.literal })}`;

const alterColumn = (
  snapshot: Snapshot.TableSnapshot,
  before: Snapshot.ColumnSnapshot,
  after: Snapshot.ColumnSnapshot,
): ReadonlyArray<string> => {
  const comment =
    // The dropped column took its comment with it.
    before.comment === after.comment && !(recomputes(before, after) && after.comment !== undefined)
      ? []
      : [columnComment(snapshot, after.name, Option.fromUndefinedOr(after.comment))];
  const { comment: _b, ...firstRest } = before;
  const { comment: _a, ...secondRest } = after;
  if (Equal.equals(secondRest, firstRest)) return comment;
  return [...alterColumnDefinition(snapshot, before, after), ...comment];
};

const alterColumnDefinition = (
  snapshot: Snapshot.TableSnapshot,
  before: Snapshot.ColumnSnapshot,
  after: Snapshot.ColumnSnapshot,
): ReadonlyArray<string> => {
  const table = snapshot.name;
  const text = `ALTER TABLE ${qn(snapshot)}`;
  const character = quote(after.name);
  const out: globalThis.Array<string> = [];
  if (recomputes(before, after)) {
    // `alterTable` adds the primary key back, with the table's other constraints.
    return [
      `${text} DROP COLUMN ${character}`,
      `${text} ADD COLUMN ${columnDefinition({ ...after, primaryKey: false })}`,
    ];
  }
  if (before.generated && !after.generated) {
    // Keeps the computed values as ordinary data.
    out.push(`${text} ALTER COLUMN ${character} DROP EXPRESSION`);
  }
  // Constraints Postgres names by convention: <table>_<column>_key / _fkey.
  if (before.unique && !after.unique)
    out.push(`${text} DROP CONSTRAINT IF EXISTS ${quote(`${table}_${after.name}_key`)}`);
  const referencesChanged = !Equal.equals(before.references, after.references);
  const renameReference =
    referencesChanged &&
    before.references !== undefined &&
    after.references !== undefined &&
    before.type === after.type &&
    before.collation === after.collation &&
    sameReference(before.references, after.references);
  if (before.references && after.references && renameReference) {
    out.push(
      `${text} RENAME CONSTRAINT ${quote(referenceName(table, before))} TO ${quote(referenceName(table, after))}`,
    );
  } else if (before.references && referencesChanged) {
    out.push(`${text} DROP CONSTRAINT IF EXISTS ${quote(referenceName(table, before))}`);
  }
  if (before.type !== after.type) {
    if (Option.isSome(defaultOf(before)))
      out.push(`${text} ALTER COLUMN ${character} DROP DEFAULT`);
    out.push(
      `${text} ALTER COLUMN ${character} TYPE ${after.type}${after.collation ? ` COLLATE ${after.collation}` : ""} USING ${character}::${after.type}`,
    );
  } else if (before.collation !== after.collation) {
    out.push(`${text} ALTER COLUMN ${character} TYPE ${after.type}${collateClause(after)}`);
  }
  // An identity column must be NOT NULL: the identity goes before NOT NULL
  // is dropped, and comes after it is set.
  const identity = alterIdentity(text, character, identityOf(before), identityOf(after));
  if (Option.isNone(identityOf(after))) out.push(...identity);
  if (before.notNull !== after.notNull) {
    out.push(`${text} ALTER COLUMN ${character} ${after.notNull ? "SET" : "DROP"} NOT NULL`);
  }
  if (Option.isSome(identityOf(after))) out.push(...identity);
  const option = defaultOf(after);
  if (!Equal.equals(defaultOf(before), option) || before.type !== after.type) {
    if (Option.isSome(option))
      out.push(`${text} ALTER COLUMN ${character} SET DEFAULT ${option.value}`);
    else if (before.type === after.type) out.push(`${text} ALTER COLUMN ${character} DROP DEFAULT`);
  }
  if (!before.unique && after.unique) {
    out.push(`${text} ADD CONSTRAINT ${quote(`${table}_${after.name}_key`)} UNIQUE (${character})`);
  }
  if (after.references && referencesChanged && !renameReference) {
    out.push(
      `${text} ADD CONSTRAINT ${quote(referenceName(table, after))} FOREIGN KEY (${character}) ${references(after.references)}`,
    );
  }
  return out;
};

/** The primary key as Postgres names it: declared, or `<table>_pkey`. */
const primaryKey = (table: Snapshot.TableSnapshot) =>
  Option.map(Snapshot.primaryKeyOf(table), (pk) => ({
    name: Option.getOrElse(pk.name, () => `${table.name}_pkey`),
    columns: pk.columns,
  }));

const rlsOf = (table: Snapshot.TableSnapshot): Option.Option<RowLevelSecurity> =>
  Option.fromUndefinedOr(tableOptions(table).rowLevelSecurity);

const forced = (rls: Option.Option<RowLevelSecurity>) =>
  Option.exists(rls, (rowLevelSecurity) => rowLevelSecurity.force);

/** `ALTER TABLE ... ENABLE / FORCE ROW LEVEL SECURITY` and back. */
const alterRls = (
  text: string,
  before: Option.Option<RowLevelSecurity>,
  after: Option.Option<RowLevelSecurity>,
): ReadonlyArray<string> => {
  return [
    ...(Option.isNone(before) && Option.isSome(after) ? [`${text} ENABLE ROW LEVEL SECURITY`] : []),
    ...(forced(before) !== forced(after)
      ? [`${text} ${forced(after) ? "FORCE" : "NO FORCE"} ROW LEVEL SECURITY`]
      : []),
    ...(Option.isSome(before) && Option.isNone(after)
      ? [`${text} DISABLE ROW LEVEL SECURITY`]
      : []),
  ];
};

/** Objects over a table's columns that dropping one removes, or that stop it being dropped. */
const columnUsers = HashSet.fromIterable([
  "index",
  "statistics",
  "trigger",
  "policy",
  "publication",
]);

const alterTable: Migration.TableRenderer["alter"] = (
  before,
  table,
  columnChanges,
  constraintChanges,
) => {
  const text = `ALTER TABLE ${qn(table)}`;
  const partitionBefore = Option.fromUndefinedOr(tableOptions(before).partitionOf);
  const partitionAfter = Option.fromUndefinedOr(tableOptions(table).partitionOf);
  const partition = alterPartition(table, partitionBefore, partitionAfter);
  // A partition's columns and constraints are its parent's: changed there.
  const stays = Option.isSome(partitionBefore) && Option.isSome(partitionAfter);
  const changes = stays ? [] : columnChanges;
  const constraints = stays ? [] : constraintChanges;
  if (partitionClause(before) !== partitionClause(table)) {
    return Migration.unsupported(
      `Table ${table.name}: partitioning a table, or changing how, needs a hand-written migration (create the new table and copy the rows)`,
    );
  }
  // Dropping a column to recompute it also drops the constraints over it.
  const recomputed = columnChanges.flatMap((columnChange) =>
    Predicate.isTagged(columnChange, "AlterColumn") &&
    recomputes(columnChange.before, columnChange.after)
      ? [columnChange.after.name]
      : [],
  );
  const usesRecomputed = (json: string) => recomputed.some((column) => mentions(json, column));
  const overRecomputed = (constraintSnapshot: Snapshot.ConstraintSnapshot): boolean =>
    constraintSnapshot.type === "check" || constraintSnapshot.type === "exclude"
      ? usesRecomputed(jsonText(constraintSnapshot))
      : constraintSnapshot.columns.some((column) => recomputed.includes(column));
  // The primary key is compared as a whole, whether it is declared on a
  // column or as a constraint: dropped first, added back last.
  const pkBefore = primaryKey(before);
  const pkAfter = primaryKey(table);
  const pkChanged =
    !Equal.equals(pkBefore, pkAfter) ||
    Option.exists(pkAfter, (pk) => pk.columns.some((column) => recomputed.includes(column)));
  const others = constraints.filter((constraint) => constraint.constraint.type !== "primaryKey");
  // A constraint that only stops being NOT VALID is validated, not recreated.
  const added = HashMap.fromIterable(
    others.flatMap((other) =>
      Predicate.isTagged(other, "AddConstraint")
        ? [[other.constraint.name, other.constraint] as const]
        : [],
    ),
  );
  const validated = HashSet.fromIterable(
    others.flatMap((other) => {
      if (!Predicate.isTagged(other, "DropConstraint") || !other.constraint.notValid) return [];
      if (overRecomputed(other.constraint)) return [];
      const { notValid: _b, ...rest } = other.constraint;
      return Option.exists(
        HashMap.get(added, other.constraint.name),
        (next) => !next.notValid && Equal.equals(rest, next),
      )
        ? [other.constraint.name]
        : [];
    }),
  );
  const validates = (constraintSnapshot: Snapshot.ConstraintSnapshot) =>
    HashSet.has(validated, constraintSnapshot.name);
  const restored = stays
    ? []
    : (table.definition.constraints ?? []).filter(
        (constraintSnapshot) =>
          constraintSnapshot.type !== "primaryKey" &&
          !HashMap.has(added, constraintSnapshot.name) &&
          overRecomputed(constraintSnapshot),
      );
  const statements = [
    ...partition.detach,
    ...(pkChanged && Option.isSome(pkBefore)
      ? [`${text} DROP CONSTRAINT IF EXISTS ${quote(pkBefore.value.name)}`]
      : []),
    ...others.flatMap((other) =>
      Predicate.isTagged(other, "DropConstraint") && !validates(other.constraint)
        ? [`${text} DROP CONSTRAINT IF EXISTS ${quote(other.constraint.name)}`]
        : [],
    ),
    ...restored.map(
      (constraintSnapshot) => `${text} DROP CONSTRAINT IF EXISTS ${quote(constraintSnapshot.name)}`,
    ),
    ...changes.flatMap((change): ReadonlyArray<string> => {
      return Match.valueTags(change, {
        AddColumn: (ch) => {
          return [
            `${text} ADD COLUMN ${columnDefinition({ ...ch.column, primaryKey: false })}`,
            ...(ch.column.comment !== undefined
              ? [columnComment(table, ch.column.name, Option.some(ch.column.comment))]
              : []),
          ];
        },
        DropColumn: (ch) => {
          return [`${text} DROP COLUMN ${quote(ch.column.name)}`];
        },
        AlterColumn: (ch) => {
          return alterColumn(table, ch.before, ch.after);
        },
      });
    }),
    ...(pkChanged && Option.isSome(pkAfter)
      ? [
          `${text} ADD CONSTRAINT ${quote(pkAfter.value.name)} PRIMARY KEY (${columnList(pkAfter.value.columns)})`,
        ]
      : []),
    ...others.flatMap((other) =>
      !Predicate.isTagged(other, "AddConstraint")
        ? []
        : HashSet.has(validated, other.constraint.name)
          ? [`${text} VALIDATE CONSTRAINT ${quote(other.constraint.name)}`]
          : [addConstraint(text, other.constraint)],
    ),
    ...restored.map((constraintSnapshot) => addConstraint(text, constraintSnapshot)),
    ...alterRls(text, rlsOf(before), rlsOf(table)),
    ...alterOptions(text, tableOptions(before), tableOptions(table)),
    ...partition.attach,
  ];
  // Postgres refuses to change the type of, or drop, a column a view reads.
  // A partition's columns change with its parent's, under its own views.
  const breaksViews = columnChanges.some(
    (columnChange) =>
      Predicate.isTagged(columnChange, "DropColumn") ||
      (Predicate.isTagged(columnChange, "AlterColumn") &&
        (columnChange.before.type !== columnChange.after.type ||
          recomputes(columnChange.before, columnChange.after))),
  );
  return {
    statements,
    invalidates: (objectSnapshot) =>
      objectSnapshot.kind === "view" || objectSnapshot.kind === "materializedView"
        ? breaksViews
        : HashSet.has(columnUsers, objectSnapshot.kind) &&
          usesRecomputed(jsonText(objectSnapshot.definition)),
  };
};

// ---------------------------------------------------------------------------
// Other kinds
// ---------------------------------------------------------------------------

const enumKind = Migration.kind<EnumDefinition>({
  create: (options) => [
    `CREATE TYPE ${qn(options)} AS ENUM (${options.definition.values.map(lit).join(", ")})`,
  ],
  drop: (options) => [`DROP TYPE IF EXISTS ${qn(options)}`],
  replace: (before, after) => {
    const old = before.definition.values;
    const next = after.definition.values;
    const kept = next.filter((value) => old.includes(value));
    if (kept.length !== old.length || kept.some((value, index) => value !== old[index])) {
      return Migration.unsupported(
        `Enum ${after.name}: values can only be added (removing or reordering ${jsonText(old)} → ${jsonText(next)} needs a hand-written migration)`,
      );
    }
    return Option.some(
      next.flatMap((value, index) => {
        if (old.includes(value)) return [];
        const anchor = next.slice(index + 1).find((name) => old.includes(name));
        return [
          `ALTER TYPE ${qn(after)} ADD VALUE ${lit(value)}${anchor ? ` BEFORE ${lit(anchor)}` : ""}`,
        ];
      }),
    );
  },
});

const domainKind = Migration.kind<DomainDefinition>({
  create: (options) => {
    const definition = options.definition;
    return [
      `CREATE DOMAIN ${qn(options)} AS ${definition.baseType}${definition.notNull ? " NOT NULL" : ""}${definition.defaultSql ? ` DEFAULT ${definition.defaultSql}` : ""}${definition.check ? ` CONSTRAINT ${quote(`${options.name}_check`)} CHECK (${definition.check})` : ""}`,
    ];
  },
  drop: (options) => [`DROP DOMAIN IF EXISTS ${qn(options)}`],
  replace: (before, after) => {
    const firstDefinition = before.definition;
    const secondDefinition = after.definition;
    if (secondDefinition.baseType !== firstDefinition.baseType) {
      return Migration.unsupported(
        `Domain ${after.name}: changing the base type needs a hand-written migration`,
      );
    }
    const text = `ALTER DOMAIN ${qn(after)}`;
    const out: globalThis.Array<string> = [];
    if (secondDefinition.check !== firstDefinition.check) {
      if (firstDefinition.check)
        out.push(`${text} DROP CONSTRAINT IF EXISTS ${quote(`${after.name}_check`)}`);
      if (secondDefinition.check)
        out.push(
          `${text} ADD CONSTRAINT ${quote(`${after.name}_check`)} CHECK (${secondDefinition.check})`,
        );
    }
    if (secondDefinition.notNull !== firstDefinition.notNull)
      out.push(`${text} ${secondDefinition.notNull ? "SET" : "DROP"} NOT NULL`);
    if (secondDefinition.defaultSql !== firstDefinition.defaultSql)
      out.push(
        secondDefinition.defaultSql
          ? `${text} SET DEFAULT ${secondDefinition.defaultSql}`
          : `${text} DROP DEFAULT`,
      );
    return Option.some(out);
  },
});

const rangeKind = Migration.kind<RangeDefinition>({
  create: (value) => {
    const definition = value.definition;
    const options = [
      `SUBTYPE = ${definition.subtype}`,
      ...(definition.subtypeOpclass ? [`SUBTYPE_OPCLASS = ${definition.subtypeOpclass}`] : []),
      ...(definition.collation ? [`COLLATION = ${quote(definition.collation)}`] : []),
      ...(definition.canonical ? [`CANONICAL = ${definition.canonical}`] : []),
      ...(definition.subtypeDiff ? [`SUBTYPE_DIFF = ${definition.subtypeDiff}`] : []),
      ...(definition.multirangeTypeName
        ? [`MULTIRANGE_TYPE_NAME = ${quote(definition.multirangeTypeName)}`]
        : []),
    ];
    return [`CREATE TYPE ${qn(value)} AS RANGE (${options.join(", ")})`];
  },
  drop: (options) => [`DROP TYPE IF EXISTS ${qn(options)}`],
  replace: (_before, after) =>
    Migration.unsupported(
      `Range type ${after.name}: Postgres cannot alter a range type; changing it needs a hand-written migration`,
    ),
});

const functionOptions = (functionDefinition: FunctionDefinition): string =>
  [
    functionDefinition.strict ? " STRICT" : "",
    functionDefinition.security ? ` SECURITY ${functionDefinition.security}` : "",
    functionDefinition.parallel ? ` PARALLEL ${functionDefinition.parallel}` : "",
    functionDefinition.leakproof ? " LEAKPROOF" : "",
    functionDefinition.cost !== undefined ? ` COST ${numericLiteral(functionDefinition.cost)}` : "",
    ...Record.toEntries(functionDefinition.set ?? {}).map(
      ([name, value]) => ` SET ${quote(name)} = ${pg.literal(value)}`,
    ),
  ].join("");

/** A dollar quote the body does not contain. */
const dollarQuote = (body: string, index = 0): string => {
  const tag = index === 0 ? "$fn$" : `$fn${index}$`;
  return body.includes(tag) ? dollarQuote(body, index + 1) : tag;
};

const createFunction = (
  objectSnapshot: Snapshot.ObjectSnapshot,
  functionDefinition: FunctionDefinition,
) => {
  const dq = dollarQuote(functionDefinition.body);
  return `CREATE OR REPLACE FUNCTION ${qn(objectSnapshot)}(${functionDefinition.args}) RETURNS ${functionDefinition.returns} LANGUAGE ${functionDefinition.language} ${functionDefinition.volatility}${functionOptions(functionDefinition)}${functionDefinition.rows !== undefined ? ` ROWS ${functionDefinition.rows}` : ""} AS ${dq}\n${functionDefinition.body}\n${dq}`;
};

/** A procedure: a function definition without a return type or volatility. */
type ProcedureDefinition = Omit<FunctionDefinition, "returns" | "volatility">;

const createProcedure = (
  objectSnapshot: Snapshot.ObjectSnapshot,
  procedureDefinition: ProcedureDefinition,
) => {
  const dq = dollarQuote(procedureDefinition.body);
  const options = [
    ...(procedureDefinition.security ? [` SECURITY ${procedureDefinition.security}`] : []),
    ...Record.toEntries(procedureDefinition.set ?? {}).map(
      ([key, value]) => ` SET ${quote(key)} = ${pg.literal(value)}`,
    ),
  ].join("");
  return `CREATE OR REPLACE PROCEDURE ${qn(objectSnapshot)}(${procedureDefinition.args}) LANGUAGE ${procedureDefinition.language}${options} AS ${dq}\n${procedureDefinition.body}\n${dq}`;
};

const procedureKind = Migration.kind<ProcedureDefinition>({
  create: (options) => [createProcedure(options, options.definition)],
  drop: (options) => {
    const definition = options.definition;
    return [`DROP PROCEDURE IF EXISTS ${qn(options)}(${definition.signature ?? definition.args})`];
  },
  replace: (before, after) => {
    const firstDefinition = before.definition;
    const secondDefinition = after.definition;
    return secondDefinition.args === firstDefinition.args
      ? Option.some([createProcedure(after, secondDefinition)])
      : Option.none();
  },
});

const functionKind = Migration.kind<FunctionDefinition>({
  create: (options) => [createFunction(options, options.definition)],
  drop: (options) => {
    const definition = options.definition;
    return [`DROP FUNCTION IF EXISTS ${qn(options)}(${definition.signature ?? definition.args})`];
  },
  replace: (before, after) => {
    const firstDefinition = before.definition;
    const secondDefinition = after.definition;
    // CREATE OR REPLACE keeps dependents, but only for the same signature.
    return secondDefinition.args === firstDefinition.args &&
      secondDefinition.returns === firstDefinition.returns
      ? Option.some([createFunction(after, secondDefinition)])
      : Option.none();
  },
});

const triggerKind = Migration.kind<TriggerDefinition>({
  create: (options) => {
    const definition = options.definition;
    return [
      `CREATE TRIGGER ${quote(options.name)} ${definition.timing} ${definition.events.join(" OR ")} ON ${qn(definedKeys({ name: definition.table, namespace: definition.tableNamespace }))} FOR EACH ${definition.forEach}${definition.when ? ` WHEN (${definition.when})` : ""} EXECUTE FUNCTION ${qn(definedKeys({ name: definition.function, namespace: definition.functionNamespace }))}()`,
    ];
  },
  drop: (options) => [
    `DROP TRIGGER IF EXISTS ${quote(options.name)} ON ${qn(
      definedKeys({
        name: options.definition.table,
        namespace: options.definition.tableNamespace,
      }),
    )}`,
  ],
});

const extensionKind = Migration.kind<ExtensionDefinition>({
  create: (options) => {
    const definition = options.definition;
    return [
      // The schema an extension goes in (pg_partman's `partman`) need not be declared.
      ...(definition.schema ? [`CREATE SCHEMA IF NOT EXISTS ${quote(definition.schema)}`] : []),
      `CREATE EXTENSION IF NOT EXISTS ${quote(options.name)}${definition.schema ? ` SCHEMA ${quote(definition.schema)}` : ""}${definition.version ? ` VERSION ${lit(definition.version)}` : ""}`,
    ];
  },
  drop: (options) => [`DROP EXTENSION IF EXISTS ${quote(options.name)}`],
  // In place, so the columns, indexes and functions that use it stay.
  replace: (before, after) => {
    const firstDefinition = before.definition;
    const secondDefinition = after.definition;
    const text = `ALTER EXTENSION ${quote(after.name)}`;
    const out: globalThis.Array<string> = [];
    if (secondDefinition.version !== firstDefinition.version)
      out.push(
        secondDefinition.version
          ? `${text} UPDATE TO ${lit(secondDefinition.version)}`
          : `${text} UPDATE`,
      );
    if (secondDefinition.schema !== firstDefinition.schema) {
      if (!secondDefinition.schema) {
        return Migration.unsupported(
          `Extension ${after.name}: name the schema to move it to instead of removing it`,
        );
      }
      out.push(`${text} SET SCHEMA ${quote(secondDefinition.schema)}`);
    }
    return Option.some(out);
  },
});

/**
 * `COMMENT ON` an object: its target is what its kind's `DROP` names
 * (`TABLE t`, `FUNCTION f(int)`, `POLICY p ON t`...).
 */
const commentOn = (
  objectSnapshot: Snapshot.ObjectSnapshot,
  text: Option.Option<string>,
): ReadonlyArray<string> => {
  const drop = Snapshot.isTable(objectSnapshot)
    ? renderer.table.drop(objectSnapshot)
    : Record.get({ ...Migration.defaultKinds(pg), ...renderer.kinds }, objectSnapshot.kind).pipe(
        Option.map((kind) => kind.drop(objectSnapshot)),
        Option.getOrUndefined,
      );
  const target =
    drop?.length === 1
      ? /^DROP ((?:MATERIALIZED )?[A-Z]+) (?:IF EXISTS )?(.+?)(?: CASCADE| RESTRICT)?$/.exec(
          Array.getUnsafe(drop, 0),
        )
      : null;
  if (!target)
    return Migration.unsupported(
      `Postgres has no comments on ${objectSnapshot.kind} objects (${objectSnapshot.name})`,
    );
  return [
    `COMMENT ON ${target[1]} ${target[2]} IS ${Option.match(text, { onNone: () => "NULL", onSome: pg.literal })}`,
  ];
};

export const renderer: Migration.Renderer = {
  dialect: pg,
  comment: (objectSnapshot, text) => commentOn(objectSnapshot, text),
  table: {
    create: (tableSnapshot) => [
      createTable(tableSnapshot),
      ...alterRls(`ALTER TABLE ${qn(tableSnapshot)}`, Option.none(), rlsOf(tableSnapshot)),
      ...tableSnapshot.definition.columns.flatMap((column) =>
        column.comment === undefined
          ? []
          : [columnComment(tableSnapshot, column.name, Option.some(column.comment))],
      ),
    ],
    drop: (tableSnapshot) => [`DROP TABLE ${qn(tableSnapshot)}`],
    alter: alterTable,
    keepsValues,
    // Renamed rather than dropped early, which needs `CASCADE` while a foreign key points to one.
    namedConstraints: {
      names: indexedConstraints,
      onColumns: columnConstraints,
      rename: (tableSnapshot, from, to) =>
        `ALTER TABLE ${qn(tableSnapshot)} RENAME CONSTRAINT ${quote(from)} TO ${quote(to)}`,
    },
  },
  kinds: {
    extension: extensionKind,
    schema: {
      create: (objectSnapshot) => [`CREATE SCHEMA IF NOT EXISTS ${quote(objectSnapshot.name)}`],
      // Not CASCADE: whatever is left in it, the migrator did not create.
      drop: (objectSnapshot) => [`DROP SCHEMA IF EXISTS ${quote(objectSnapshot.name)}`],
    },
    materializedView: Migration.kind<MaterializedViewDefinition>({
      create: (options) => {
        const definition = options.definition;
        return [
          `CREATE MATERIALIZED VIEW ${qn(options)} AS ${definition.sql}${definition.withNoData ? " WITH NO DATA" : ""}`,
        ];
      },
      drop: (options) => [`DROP MATERIALIZED VIEW IF EXISTS ${qn(options)}`],
    }),
    sequence: Migration.kind<Sequence.SequenceDefinition>({
      create: (value) => {
        const options = Sequence.optionsSql(value.definition);
        return [`CREATE SEQUENCE ${qn(value)}${options ? ` ${options}` : ""}`];
      },
      drop: (options) => [`DROP SEQUENCE IF EXISTS ${qn(options)}`],
      // How far it has counted.
      holdsData: () => true,
      // In place, so the defaults that use it stay.
      replace: (before, after) => {
        const options = Sequence.optionsSql(after.definition, before.definition);
        return Option.some(options ? [`ALTER SEQUENCE ${qn(after)} ${options}`] : []);
      },
    }),
    enum: enumKind,
    domain: domainKind,
    range: rangeKind,
    function: functionKind,
    procedure: procedureKind,
    trigger: triggerKind,
    ...Role.kinds,
    ...Policy.kinds,
    ...Collation.kinds,
    ...Statistics.kinds,
    ...Publication.kinds,
    ...EventTrigger.kinds,
    ...Aggregate.kinds,
    ...Operator.kinds,
    ...Cast.kinds,
    ...Composite.kinds,
    ...PgCron.kinds,
    ...Timescaledb.kinds,
    ...PgPartman.kinds,
    ...PgSqueeze.kinds,
  },
};

const migrator = Migration.make({
  renderer,
  stateTableDdl: `CREATE TABLE IF NOT EXISTS ${quote(Migration.stateTable)} (
  "id" integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "database" text NOT NULL,
  "snapshot" text NOT NULL,
  "statements" text NOT NULL,
  "applied_at" bigint NOT NULL
)`,
  begin: (sql) =>
    Effect.asVoid(sql.unsafe(`SELECT pg_advisory_xact_lock(hashtext('effect-orm/migrate'))`)),
  tryBegin: (sql) =>
    Effect.map(
      sql.unsafe<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('effect-orm/migrate')) AS locked`,
      ).withoutTransform,
      (rows) => rows[0]?.locked === true,
    ),
});

export const { plan, apply, baseline, history } = migrator;
export const stateTable = Migration.stateTable;

/**
 * Postgres for migration files and the `effect-orm` command: its renderer,
 * this migrator, drizzle-kit's snapshots for `baseline`, and the catalogs
 * for `verify`.
 */
export const dialect: MigrationFiles.Dialect = {
  renderer,
  migrator,
  drizzleKit: (files, declared) => {
    const state = DrizzleKit.reconstruct(files);
    return { id: state.id, comparison: DrizzleKit.compare(declared, state) };
  },
  verify: (declared) => Catalog.verify(declared),
};
export type Plan = Migration.Plan;
export const {
  BaselineError,
  DatabaseAheadError,
  DestructiveMigrationError,
  StateError,
  UnsupportedChangeError,
} = Migration;
