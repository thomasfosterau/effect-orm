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
const q = pg.quote;
/** An object's namespace-qualified name: `"core"."node"`. */
const qn = (o: { readonly name: string; readonly namespace?: string }) =>
  Dialect.quoteQualified(pg, Option.fromUndefinedOr(o.namespace), o.name);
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
  json.toLowerCase().includes(jsonText(q(column).slice(1, -1)).slice(1, -1).toLowerCase());

const columnList = (columns: ReadonlyArray<string>) => columns.map(q).join(", ");

const actions = (fk: { readonly onDelete?: string; readonly onUpdate?: string }): string =>
  `${fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate.toUpperCase()}` : ""}`;

/** The name of a column's foreign key: declared, or Postgres's `<table>_<column>_fkey`. */
const referenceName = (table: string, col: Snapshot.ColumnSnapshot) =>
  col.references?.name ?? `${table}_${col.name}_fkey`;

const references = (ref: NonNullable<Snapshot.ColumnSnapshot["references"]>) =>
  `REFERENCES ${Dialect.quoteQualified(pg, Option.fromUndefinedOr(ref.namespace), ref.table)}(${q(ref.column)})${actions(ref)}`;

const sameReference = (
  a: NonNullable<Snapshot.ColumnSnapshot["references"]>,
  b: NonNullable<Snapshot.ColumnSnapshot["references"]>,
) => {
  const { name: _a, ...restA } = a;
  const { name: _b, ...restB } = b;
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
  t: string,
  c: string,
  from: Option.Option<Snapshot.IdentitySnapshot>,
  to: Option.Option<Snapshot.IdentitySnapshot>,
): ReadonlyArray<string> => {
  if (Equal.equals(from, to)) return [];
  if (Option.isNone(to)) return [`${t} ALTER COLUMN ${c} DROP IDENTITY IF EXISTS`];
  if (Option.isNone(from)) return [`${t} ALTER COLUMN ${c} ADD ${identityClause(to.value)}`];
  const { always: a, ...next } = to.value;
  const { always: b, ...prior } = from.value;
  const out: globalThis.Array<string> = [];
  if (a !== b) out.push(`${t} ALTER COLUMN ${c} SET GENERATED ${a ? "ALWAYS" : "BY DEFAULT"}`);
  const options = Sequence.optionClauses(next, prior);
  if (Array.isReadonlyArrayNonEmpty(options)) {
    out.push(`${t} ALTER COLUMN ${c} ${options.map((o) => `SET ${o}`).join(" ")}`);
  }
  return out;
};

/** A column's ` COLLATE`; `"default"` when it goes back to the default. */
const collateClause = (col: Snapshot.ColumnSnapshot) =>
  col.collation ? ` COLLATE ${col.collation}` : ` COLLATE "default"`;

export const columnDefinition = (col: Snapshot.ColumnSnapshot): string => {
  let line = `${q(col.name)} ${col.type}${col.collation ? ` COLLATE ${col.collation}` : ""}`;
  if (col.generated) {
    line += ` GENERATED ALWAYS AS (${col.generated.expression}) ${col.generated.mode.toUpperCase()}`;
  }
  if (col.identity) line += ` ${identityClause(col.identity)}`;
  else if (col.autoIncrement) line += " GENERATED BY DEFAULT AS IDENTITY";
  if (col.primaryKey) line += " PRIMARY KEY";
  if (col.notNull && !col.primaryKey) line += " NOT NULL";
  if (col.unique) line += " UNIQUE";
  line += Option.match(defaultOf(col), { onNone: () => "", onSome: (d) => ` DEFAULT ${d}` });
  if (col.references) {
    if (col.references.name !== undefined) line += ` CONSTRAINT ${q(col.references.name)}`;
    line += ` ${references(col.references)}`;
  }
  return line;
};

export const constraintDefinition = (c: Snapshot.ConstraintSnapshot): string => {
  const body = constraintBody(c, {
    columnList,
    unique: (k) =>
      `UNIQUE${k.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${columnList(k.columns)})`,
    foreignKey: (k) =>
      `FOREIGN KEY (${columnList(k.columns)}) REFERENCES ${Dialect.quoteQualified(pg, Option.fromUndefinedOr(k.references.namespace), k.references.table)}(${columnList(k.references.columns)})${actions(k)}`,
    exclude: (k) =>
      `EXCLUDE USING ${k.using} (${k.elements.map((e) => `${e.expression} WITH ${e.operator}`).join(", ")})${k.where !== undefined ? ` WHERE (${k.where})` : ""}`,
  });
  if (c.onConflict !== undefined) {
    return Migration.unsupported(`ON CONFLICT on constraint ${c.name} is SQLite only`);
  }
  const deferrable =
    c.deferrable === undefined
      ? ""
      : ` DEFERRABLE INITIALLY ${c.deferrable === "deferred" ? "DEFERRED" : "IMMEDIATE"}`;
  return `CONSTRAINT ${q(c.name)} ${body}${deferrable}`;
};

/**
 * `ADD CONSTRAINT` on a table that exists: `NOT VALID` skips checking its
 * rows (check and foreign keys only).
 */
const addConstraint = (t: string, c: Snapshot.ConstraintSnapshot): string =>
  `${t} ADD ${constraintDefinition(c)}${c.notValid ? " NOT VALID" : ""}`;

/** The names of a column's constraints that an index backs. */
const indexedOn = (table: Snapshot.TableSnapshot, c: Snapshot.ColumnSnapshot) => [
  ...(c.primaryKey ? [`${table.name}_pkey`] : []),
  ...(c.unique ? [`${table.name}_${c.name}_key`] : []),
];

/** The names of the constraints declared on a table's columns. */
const columnConstraints = (table: Snapshot.TableSnapshot): ReadonlyArray<string> =>
  table.definition.columns.flatMap((c) => [
    ...indexedOn(table, c),
    ...(c.references ? [referenceName(table.name, c)] : []),
  ]);

/**
 * The names of a table's constraints that an index backs. Postgres keeps them
 * with its schema's tables, views and indexes, so no two may be the same.
 */
const indexedConstraints = (table: Snapshot.TableSnapshot): ReadonlyArray<string> => [
  ...table.definition.columns.flatMap((c) => indexedOn(table, c)),
  ...(table.definition.constraints ?? []).flatMap((c) =>
    c.type === "primaryKey" || c.type === "unique" || c.type === "exclude" ? [c.name] : [],
  ),
];

/** `PARTITION BY ...` for a partitioned table (see `Table.partitionBy`), or nothing. */
const partitionClause = (table: Snapshot.TableSnapshot): string => {
  const p = tableOptions(table).partitionBy;
  return p ? ` PARTITION BY ${p.method} (${p.keys.join(", ")})` : "";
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

const qualified = (name: ReadonlyArray<string>): string => name.map(q).join(".");

const storageList = (storage: Readonly<globalThis.Record<string, string>>): string =>
  Record.toEntries(storage)
    .map(([k, v]) => `${k} = ${v}`)
    .join(", ");

export const createTable = (table: Snapshot.TableSnapshot): string => {
  const o = tableOptions(table);
  Option.map(
    Array.findFirst(["strict", "withoutRowid"], (k) => k in o),
    (k) => Migration.unsupported(`Table ${table.name}: Postgres has no ${k} (a SQLite option)`),
  );
  const inherits = o.inherits?.length ? ` INHERITS (${o.inherits.map(qualified).join(", ")})` : "";
  const storage = o.storage && Array.isReadonlyArrayNonEmpty(Record.keys(o.storage));
  const tail = `${partitionClause(table)}${storage ? ` WITH (${storageList(o.storage)})` : ""}${
    o.tablespace ? ` TABLESPACE ${q(o.tablespace)}` : ""
  }`;
  if (o.partitionOf) {
    const keyed = table.definition.columns.filter((c) => c.primaryKey || c.unique || c.references);
    if (
      Array.isReadonlyArrayNonEmpty(keyed) ||
      Array.isReadonlyArrayNonEmpty(table.definition.constraints ?? []) ||
      o.inherits?.length
    ) {
      return Migration.unsupported(
        `Table ${table.name}: a partition takes its keys and constraints from its parent; declare them there`,
      );
    }
    return `CREATE ${o.unlogged ? "UNLOGGED " : ""}TABLE ${qn(table)} PARTITION OF ${qualified(o.partitionOf.parent)} ${o.partitionOf.bound}${tail}`;
  }
  return `CREATE ${o.unlogged ? "UNLOGGED " : ""}TABLE ${qn(table)} (\n  ${[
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
            (p) => `ALTER TABLE ${qualified(p.parent)} DETACH PARTITION ${qn(table)}`,
          ),
        ),
        attach: Option.toArray(
          Option.map(
            after,
            (p) => `ALTER TABLE ${qualified(p.parent)} ATTACH PARTITION ${qn(table)} ${p.bound}`,
          ),
        ),
      };

/** `SET LOGGED`, storage parameters, `SET TABLESPACE` and `INHERIT` changes. */
const alterOptions = (
  t: string,
  before: TableOptions,
  after: TableOptions,
): ReadonlyArray<string> => {
  const out: globalThis.Array<string> = [];
  if ((before.unlogged ?? false) !== (after.unlogged ?? false)) {
    out.push(`${t} SET ${after.unlogged ? "UNLOGGED" : "LOGGED"}`);
  }
  const sb = before.storage ?? {};
  const sa = after.storage ?? {};
  const set = Record.fromEntries(Record.toEntries(sa).filter(([k, v]) => sb[k] !== v));
  const reset = Record.keys(sb).filter((k) => !(k in sa));
  if (Array.isReadonlyArrayNonEmpty(Record.keys(set))) out.push(`${t} SET (${storageList(set)})`);
  if (Array.isReadonlyArrayNonEmpty(reset)) out.push(`${t} RESET (${reset.join(", ")})`);
  if (before.tablespace !== after.tablespace) {
    out.push(`${t} SET TABLESPACE ${q(after.tablespace ?? "pg_default")}`);
  }
  const pb = (before.inherits ?? []).map(qualified);
  const pa = (after.inherits ?? []).map(qualified);
  Array.forEach(pb, (p) => {
    if (!pa.includes(p)) out.push(`${t} NO INHERIT ${p}`);
  });
  Array.forEach(pa, (p) => {
    if (!pb.includes(p)) out.push(`${t} INHERIT ${p}`);
  });
  return out;
};

/** `COMMENT ON COLUMN`, or clearing it. */
const columnComment = (
  table: Snapshot.TableSnapshot,
  column: string,
  text: Option.Option<string>,
): string =>
  `COMMENT ON COLUMN ${qn(table)}.${q(column)} IS ${Option.match(text, { onNone: () => "NULL", onSome: pg.literal })}`;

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
  const { comment: _b, ...b } = before;
  const { comment: _a, ...a } = after;
  if (Equal.equals(a, b)) return comment;
  return [...alterColumnDefinition(snapshot, before, after), ...comment];
};

const alterColumnDefinition = (
  snapshot: Snapshot.TableSnapshot,
  before: Snapshot.ColumnSnapshot,
  after: Snapshot.ColumnSnapshot,
): ReadonlyArray<string> => {
  const table = snapshot.name;
  const t = `ALTER TABLE ${qn(snapshot)}`;
  const c = q(after.name);
  const out: globalThis.Array<string> = [];
  if (recomputes(before, after)) {
    // `alterTable` adds the primary key back, with the table's other constraints.
    return [
      `${t} DROP COLUMN ${c}`,
      `${t} ADD COLUMN ${columnDefinition({ ...after, primaryKey: false })}`,
    ];
  }
  if (before.generated && !after.generated) {
    // Keeps the computed values as ordinary data.
    out.push(`${t} ALTER COLUMN ${c} DROP EXPRESSION`);
  }
  // Constraints Postgres names by convention: <table>_<column>_key / _fkey.
  if (before.unique && !after.unique)
    out.push(`${t} DROP CONSTRAINT IF EXISTS ${q(`${table}_${after.name}_key`)}`);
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
      `${t} RENAME CONSTRAINT ${q(referenceName(table, before))} TO ${q(referenceName(table, after))}`,
    );
  } else if (before.references && referencesChanged) {
    out.push(`${t} DROP CONSTRAINT IF EXISTS ${q(referenceName(table, before))}`);
  }
  if (before.type !== after.type) {
    if (Option.isSome(defaultOf(before))) out.push(`${t} ALTER COLUMN ${c} DROP DEFAULT`);
    out.push(
      `${t} ALTER COLUMN ${c} TYPE ${after.type}${after.collation ? ` COLLATE ${after.collation}` : ""} USING ${c}::${after.type}`,
    );
  } else if (before.collation !== after.collation) {
    out.push(`${t} ALTER COLUMN ${c} TYPE ${after.type}${collateClause(after)}`);
  }
  // An identity column must be NOT NULL: the identity goes before NOT NULL
  // is dropped, and comes after it is set.
  const identity = alterIdentity(t, c, identityOf(before), identityOf(after));
  if (Option.isNone(identityOf(after))) out.push(...identity);
  if (before.notNull !== after.notNull) {
    out.push(`${t} ALTER COLUMN ${c} ${after.notNull ? "SET" : "DROP"} NOT NULL`);
  }
  if (Option.isSome(identityOf(after))) out.push(...identity);
  const d = defaultOf(after);
  if (!Equal.equals(defaultOf(before), d) || before.type !== after.type) {
    if (Option.isSome(d)) out.push(`${t} ALTER COLUMN ${c} SET DEFAULT ${d.value}`);
    else if (before.type === after.type) out.push(`${t} ALTER COLUMN ${c} DROP DEFAULT`);
  }
  if (!before.unique && after.unique) {
    out.push(`${t} ADD CONSTRAINT ${q(`${table}_${after.name}_key`)} UNIQUE (${c})`);
  }
  if (after.references && referencesChanged && !renameReference) {
    out.push(
      `${t} ADD CONSTRAINT ${q(referenceName(table, after))} FOREIGN KEY (${c}) ${references(after.references)}`,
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

const forced = (rls: Option.Option<RowLevelSecurity>) => Option.exists(rls, (r) => r.force);

/** `ALTER TABLE ... ENABLE / FORCE ROW LEVEL SECURITY` and back. */
const alterRls = (
  t: string,
  before: Option.Option<RowLevelSecurity>,
  after: Option.Option<RowLevelSecurity>,
): ReadonlyArray<string> => {
  return [
    ...(Option.isNone(before) && Option.isSome(after) ? [`${t} ENABLE ROW LEVEL SECURITY`] : []),
    ...(forced(before) !== forced(after)
      ? [`${t} ${forced(after) ? "FORCE" : "NO FORCE"} ROW LEVEL SECURITY`]
      : []),
    ...(Option.isSome(before) && Option.isNone(after) ? [`${t} DISABLE ROW LEVEL SECURITY`] : []),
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
  const t = `ALTER TABLE ${qn(table)}`;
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
  const recomputed = columnChanges.flatMap((c) =>
    Predicate.isTagged(c, "AlterColumn") && recomputes(c.before, c.after) ? [c.after.name] : [],
  );
  const usesRecomputed = (json: string) => recomputed.some((column) => mentions(json, column));
  const overRecomputed = (c: Snapshot.ConstraintSnapshot): boolean =>
    c.type === "check" || c.type === "exclude"
      ? usesRecomputed(jsonText(c))
      : c.columns.some((column) => recomputed.includes(column));
  // The primary key is compared as a whole, whether it is declared on a
  // column or as a constraint: dropped first, added back last.
  const pkBefore = primaryKey(before);
  const pkAfter = primaryKey(table);
  const pkChanged =
    !Equal.equals(pkBefore, pkAfter) ||
    Option.exists(pkAfter, (pk) => pk.columns.some((column) => recomputed.includes(column)));
  const others = constraints.filter((c) => c.constraint.type !== "primaryKey");
  // A constraint that only stops being NOT VALID is validated, not recreated.
  const added = HashMap.fromIterable(
    others.flatMap((c) =>
      Predicate.isTagged(c, "AddConstraint") ? [[c.constraint.name, c.constraint] as const] : [],
    ),
  );
  const validated = HashSet.fromIterable(
    others.flatMap((c) => {
      if (!Predicate.isTagged(c, "DropConstraint") || !c.constraint.notValid) return [];
      if (overRecomputed(c.constraint)) return [];
      const { notValid: _b, ...rest } = c.constraint;
      return Option.exists(
        HashMap.get(added, c.constraint.name),
        (next) => !next.notValid && Equal.equals(rest, next),
      )
        ? [c.constraint.name]
        : [];
    }),
  );
  const validates = (c: Snapshot.ConstraintSnapshot) => HashSet.has(validated, c.name);
  const restored = stays
    ? []
    : (table.definition.constraints ?? []).filter(
        (c) => c.type !== "primaryKey" && !HashMap.has(added, c.name) && overRecomputed(c),
      );
  const statements = [
    ...partition.detach,
    ...(pkChanged && Option.isSome(pkBefore)
      ? [`${t} DROP CONSTRAINT IF EXISTS ${q(pkBefore.value.name)}`]
      : []),
    ...others.flatMap((c) =>
      Predicate.isTagged(c, "DropConstraint") && !validates(c.constraint)
        ? [`${t} DROP CONSTRAINT IF EXISTS ${q(c.constraint.name)}`]
        : [],
    ),
    ...restored.map((c) => `${t} DROP CONSTRAINT IF EXISTS ${q(c.name)}`),
    ...changes.flatMap((change): ReadonlyArray<string> => {
      return Match.valueTags(change, {
        AddColumn: (ch) => {
          return [
            `${t} ADD COLUMN ${columnDefinition({ ...ch.column, primaryKey: false })}`,
            ...(ch.column.comment !== undefined
              ? [columnComment(table, ch.column.name, Option.some(ch.column.comment))]
              : []),
          ];
        },
        DropColumn: (ch) => {
          return [`${t} DROP COLUMN ${q(ch.column.name)}`];
        },
        AlterColumn: (ch) => {
          return alterColumn(table, ch.before, ch.after);
        },
      });
    }),
    ...(pkChanged && Option.isSome(pkAfter)
      ? [
          `${t} ADD CONSTRAINT ${q(pkAfter.value.name)} PRIMARY KEY (${columnList(pkAfter.value.columns)})`,
        ]
      : []),
    ...others.flatMap((c) =>
      !Predicate.isTagged(c, "AddConstraint")
        ? []
        : HashSet.has(validated, c.constraint.name)
          ? [`${t} VALIDATE CONSTRAINT ${q(c.constraint.name)}`]
          : [addConstraint(t, c.constraint)],
    ),
    ...restored.map((c) => addConstraint(t, c)),
    ...alterRls(t, rlsOf(before), rlsOf(table)),
    ...alterOptions(t, tableOptions(before), tableOptions(table)),
    ...partition.attach,
  ];
  // Postgres refuses to change the type of, or drop, a column a view reads.
  // A partition's columns change with its parent's, under its own views.
  const breaksViews = columnChanges.some(
    (c) =>
      Predicate.isTagged(c, "DropColumn") ||
      (Predicate.isTagged(c, "AlterColumn") &&
        (c.before.type !== c.after.type || recomputes(c.before, c.after))),
  );
  return {
    statements,
    invalidates: (d) =>
      d.kind === "view" || d.kind === "materializedView"
        ? breaksViews
        : HashSet.has(columnUsers, d.kind) && usesRecomputed(jsonText(d.definition)),
  };
};

// ---------------------------------------------------------------------------
// Other kinds
// ---------------------------------------------------------------------------

const enumKind = Migration.kind<EnumDefinition>({
  create: (o) => [`CREATE TYPE ${qn(o)} AS ENUM (${o.definition.values.map(lit).join(", ")})`],
  drop: (o) => [`DROP TYPE IF EXISTS ${qn(o)}`],
  replace: (before, after) => {
    const old = before.definition.values;
    const next = after.definition.values;
    const kept = next.filter((v) => old.includes(v));
    if (kept.length !== old.length || kept.some((v, i) => v !== old[i])) {
      return Migration.unsupported(
        `Enum ${after.name}: values can only be added (removing or reordering ${jsonText(old)} → ${jsonText(next)} needs a hand-written migration)`,
      );
    }
    return Option.some(
      next.flatMap((v, i) => {
        if (old.includes(v)) return [];
        const anchor = next.slice(i + 1).find((n) => old.includes(n));
        return [
          `ALTER TYPE ${qn(after)} ADD VALUE ${lit(v)}${anchor ? ` BEFORE ${lit(anchor)}` : ""}`,
        ];
      }),
    );
  },
});

const domainKind = Migration.kind<DomainDefinition>({
  create: (o) => {
    const d = o.definition;
    return [
      `CREATE DOMAIN ${qn(o)} AS ${d.baseType}${d.notNull ? " NOT NULL" : ""}${d.defaultSql ? ` DEFAULT ${d.defaultSql}` : ""}${d.check ? ` CONSTRAINT ${q(`${o.name}_check`)} CHECK (${d.check})` : ""}`,
    ];
  },
  drop: (o) => [`DROP DOMAIN IF EXISTS ${qn(o)}`],
  replace: (before, after) => {
    const b = before.definition;
    const a = after.definition;
    if (a.baseType !== b.baseType) {
      return Migration.unsupported(
        `Domain ${after.name}: changing the base type needs a hand-written migration`,
      );
    }
    const t = `ALTER DOMAIN ${qn(after)}`;
    const out: globalThis.Array<string> = [];
    if (a.check !== b.check) {
      if (b.check) out.push(`${t} DROP CONSTRAINT IF EXISTS ${q(`${after.name}_check`)}`);
      if (a.check) out.push(`${t} ADD CONSTRAINT ${q(`${after.name}_check`)} CHECK (${a.check})`);
    }
    if (a.notNull !== b.notNull) out.push(`${t} ${a.notNull ? "SET" : "DROP"} NOT NULL`);
    if (a.defaultSql !== b.defaultSql)
      out.push(a.defaultSql ? `${t} SET DEFAULT ${a.defaultSql}` : `${t} DROP DEFAULT`);
    return Option.some(out);
  },
});

const rangeKind = Migration.kind<RangeDefinition>({
  create: (o) => {
    const d = o.definition;
    const options = [
      `SUBTYPE = ${d.subtype}`,
      ...(d.subtypeOpclass ? [`SUBTYPE_OPCLASS = ${d.subtypeOpclass}`] : []),
      ...(d.collation ? [`COLLATION = ${q(d.collation)}`] : []),
      ...(d.canonical ? [`CANONICAL = ${d.canonical}`] : []),
      ...(d.subtypeDiff ? [`SUBTYPE_DIFF = ${d.subtypeDiff}`] : []),
      ...(d.multirangeTypeName ? [`MULTIRANGE_TYPE_NAME = ${q(d.multirangeTypeName)}`] : []),
    ];
    return [`CREATE TYPE ${qn(o)} AS RANGE (${options.join(", ")})`];
  },
  drop: (o) => [`DROP TYPE IF EXISTS ${qn(o)}`],
  replace: (_before, after) =>
    Migration.unsupported(
      `Range type ${after.name}: Postgres cannot alter a range type; changing it needs a hand-written migration`,
    ),
});

const functionOptions = (d: FunctionDefinition): string =>
  [
    d.strict ? " STRICT" : "",
    d.security ? ` SECURITY ${d.security}` : "",
    d.parallel ? ` PARALLEL ${d.parallel}` : "",
    d.leakproof ? " LEAKPROOF" : "",
    d.cost !== undefined ? ` COST ${numericLiteral(d.cost)}` : "",
    ...Record.toEntries(d.set ?? {}).map(
      ([name, value]) => ` SET ${q(name)} = ${pg.literal(value)}`,
    ),
  ].join("");

/** A dollar quote the body does not contain. */
const dollarQuote = (body: string, i = 0): string => {
  const tag = i === 0 ? "$fn$" : `$fn${i}$`;
  return body.includes(tag) ? dollarQuote(body, i + 1) : tag;
};

const createFunction = (o: Snapshot.ObjectSnapshot, d: FunctionDefinition) => {
  const dq = dollarQuote(d.body);
  return `CREATE OR REPLACE FUNCTION ${qn(o)}(${d.args}) RETURNS ${d.returns} LANGUAGE ${d.language} ${d.volatility}${functionOptions(d)}${d.rows !== undefined ? ` ROWS ${d.rows}` : ""} AS ${dq}\n${d.body}\n${dq}`;
};

/** A procedure: a function definition without a return type or volatility. */
type ProcedureDefinition = Omit<FunctionDefinition, "returns" | "volatility">;

const createProcedure = (o: Snapshot.ObjectSnapshot, d: ProcedureDefinition) => {
  const dq = dollarQuote(d.body);
  const options = [
    ...(d.security ? [` SECURITY ${d.security}`] : []),
    ...Record.toEntries(d.set ?? {}).map(([k, v]) => ` SET ${q(k)} = ${pg.literal(v)}`),
  ].join("");
  return `CREATE OR REPLACE PROCEDURE ${qn(o)}(${d.args}) LANGUAGE ${d.language}${options} AS ${dq}\n${d.body}\n${dq}`;
};

const procedureKind = Migration.kind<ProcedureDefinition>({
  create: (o) => [createProcedure(o, o.definition)],
  drop: (o) => {
    const d = o.definition;
    return [`DROP PROCEDURE IF EXISTS ${qn(o)}(${d.signature ?? d.args})`];
  },
  replace: (before, after) => {
    const b = before.definition;
    const a = after.definition;
    return a.args === b.args ? Option.some([createProcedure(after, a)]) : Option.none();
  },
});

const functionKind = Migration.kind<FunctionDefinition>({
  create: (o) => [createFunction(o, o.definition)],
  drop: (o) => {
    const d = o.definition;
    return [`DROP FUNCTION IF EXISTS ${qn(o)}(${d.signature ?? d.args})`];
  },
  replace: (before, after) => {
    const b = before.definition;
    const a = after.definition;
    // CREATE OR REPLACE keeps dependents, but only for the same signature.
    return a.args === b.args && a.returns === b.returns
      ? Option.some([createFunction(after, a)])
      : Option.none();
  },
});

const triggerKind = Migration.kind<TriggerDefinition>({
  create: (o) => {
    const d = o.definition;
    return [
      `CREATE TRIGGER ${q(o.name)} ${d.timing} ${d.events.join(" OR ")} ON ${qn(definedKeys({ name: d.table, namespace: d.tableNamespace }))} FOR EACH ${d.forEach}${d.when ? ` WHEN (${d.when})` : ""} EXECUTE FUNCTION ${qn(definedKeys({ name: d.function, namespace: d.functionNamespace }))}()`,
    ];
  },
  drop: (o) => [
    `DROP TRIGGER IF EXISTS ${q(o.name)} ON ${qn(
      definedKeys({
        name: o.definition.table,
        namespace: o.definition.tableNamespace,
      }),
    )}`,
  ],
});

const extensionKind = Migration.kind<ExtensionDefinition>({
  create: (o) => {
    const d = o.definition;
    return [
      // The schema an extension goes in (pg_partman's `partman`) need not be declared.
      ...(d.schema ? [`CREATE SCHEMA IF NOT EXISTS ${q(d.schema)}`] : []),
      `CREATE EXTENSION IF NOT EXISTS ${q(o.name)}${d.schema ? ` SCHEMA ${q(d.schema)}` : ""}${d.version ? ` VERSION ${lit(d.version)}` : ""}`,
    ];
  },
  drop: (o) => [`DROP EXTENSION IF EXISTS ${q(o.name)}`],
  // In place, so the columns, indexes and functions that use it stay.
  replace: (before, after) => {
    const b = before.definition;
    const a = after.definition;
    const t = `ALTER EXTENSION ${q(after.name)}`;
    const out: globalThis.Array<string> = [];
    if (a.version !== b.version)
      out.push(a.version ? `${t} UPDATE TO ${lit(a.version)}` : `${t} UPDATE`);
    if (a.schema !== b.schema) {
      if (!a.schema) {
        return Migration.unsupported(
          `Extension ${after.name}: name the schema to move it to instead of removing it`,
        );
      }
      out.push(`${t} SET SCHEMA ${q(a.schema)}`);
    }
    return Option.some(out);
  },
});

/**
 * `COMMENT ON` an object: its target is what its kind's `DROP` names
 * (`TABLE t`, `FUNCTION f(int)`, `POLICY p ON t`...).
 */
const commentOn = (
  o: Snapshot.ObjectSnapshot,
  text: Option.Option<string>,
): ReadonlyArray<string> => {
  const drop = Snapshot.isTable(o)
    ? renderer.table.drop(o)
    : Record.get({ ...Migration.defaultKinds(pg), ...renderer.kinds }, o.kind).pipe(
        Option.map((kind) => kind.drop(o)),
        Option.getOrUndefined,
      );
  const target =
    drop?.length === 1
      ? /^DROP ((?:MATERIALIZED )?[A-Z]+) (?:IF EXISTS )?(.+?)(?: CASCADE| RESTRICT)?$/.exec(
          Array.getUnsafe(drop, 0),
        )
      : null;
  if (!target)
    return Migration.unsupported(`Postgres has no comments on ${o.kind} objects (${o.name})`);
  return [
    `COMMENT ON ${target[1]} ${target[2]} IS ${Option.match(text, { onNone: () => "NULL", onSome: pg.literal })}`,
  ];
};

export const renderer: Migration.Renderer = {
  dialect: pg,
  comment: (o, text) => commentOn(o, text),
  table: {
    create: (t) => [
      createTable(t),
      ...alterRls(`ALTER TABLE ${qn(t)}`, Option.none(), rlsOf(t)),
      ...t.definition.columns.flatMap((c) =>
        c.comment === undefined ? [] : [columnComment(t, c.name, Option.some(c.comment))],
      ),
    ],
    drop: (t) => [`DROP TABLE ${qn(t)}`],
    alter: alterTable,
    keepsValues,
    // Renamed rather than dropped early, which needs `CASCADE` while a foreign key points to one.
    namedConstraints: {
      names: indexedConstraints,
      onColumns: columnConstraints,
      rename: (t, from, to) => `ALTER TABLE ${qn(t)} RENAME CONSTRAINT ${q(from)} TO ${q(to)}`,
    },
  },
  kinds: {
    extension: extensionKind,
    schema: {
      create: (o) => [`CREATE SCHEMA IF NOT EXISTS ${q(o.name)}`],
      // Not CASCADE: whatever is left in it, the migrator did not create.
      drop: (o) => [`DROP SCHEMA IF EXISTS ${q(o.name)}`],
    },
    materializedView: Migration.kind<MaterializedViewDefinition>({
      create: (o) => {
        const d = o.definition;
        return [
          `CREATE MATERIALIZED VIEW ${qn(o)} AS ${d.sql}${d.withNoData ? " WITH NO DATA" : ""}`,
        ];
      },
      drop: (o) => [`DROP MATERIALIZED VIEW IF EXISTS ${qn(o)}`],
    }),
    sequence: Migration.kind<Sequence.SequenceDefinition>({
      create: (o) => {
        const options = Sequence.optionsSql(o.definition);
        return [`CREATE SEQUENCE ${qn(o)}${options ? ` ${options}` : ""}`];
      },
      drop: (o) => [`DROP SEQUENCE IF EXISTS ${qn(o)}`],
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
  stateTableDdl: `CREATE TABLE IF NOT EXISTS ${q(Migration.stateTable)} (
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
