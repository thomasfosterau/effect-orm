/**
 * Reading what drizzle-kit (1.0) left behind, to take a database over from it.
 *
 * drizzle-kit writes one `snapshot.json` per migration folder. From format 9
 * on, the first is a `base` snapshot holding every entity (`ddl`), and each
 * later one a `diff` holding only its migration's changes (`deltas`), chained
 * to its parents through `prevIds`. {@link reconstruct} replays that chain
 * into the state after the newest migration, as drizzle-kit's own
 * `reconstruct` does, and {@link compare} checks a declaration against it.
 */
import type { SqlNullable } from "@thomasfosterau/effect-orm/internal/wire";
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import { Dialect, type Snapshot } from "@thomasfosterau/effect-orm";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import type { EnumDefinition } from "./Type.ts";
import * as P from "effect/Predicate";
import * as Arr from "effect/Array";
import * as R from "effect/Record";
import * as Str from "effect/String";
import * as Match from "effect/Match";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

const JsonText = Schema.fromJsonString(Schema.Unknown);

/** One drizzle-kit entity: a table, column, index, constraint, enum, view... */
export interface Row extends UnknownFields {
  readonly entityType: string;
}

/** The database as drizzle-kit last migrated it. */
export interface State {
  /** The id of the newest snapshot. */
  readonly id: string;
  readonly rows: ReadonlyArray<Row>;
  /**
   * Whether `rows` lists the installed extensions (`extensions` rows). A
   * live database does; drizzle-kit does not track extensions.
   */
  readonly extensions?: boolean;
  /**
   * Custom migrations (`drizzle-kit generate --custom`) in the history: their
   * hand-written SQL ran, but their snapshot is a copy of the one before, so
   * what they set up is in the database and in no snapshot.
   */
  readonly custom?: ReadonlyArray<CustomMigration>;
}

/** A custom drizzle-kit migration, and what its SQL creates or changes. */
export interface CustomMigration {
  readonly folder: string;
  readonly touches: Touches;
}

/** Names a migration's SQL creates or changes, spelled as the comparison spells them. */
export interface Touches {
  readonly tables: ReadonlySet<string>;
  /** `table.column`. */
  readonly columns: ReadonlySet<string>;
  /** Tables it adds constraints to. */
  readonly constraintTables: ReadonlySet<string>;
  readonly indexes: ReadonlySet<string>;
  readonly views: ReadonlySet<string>;
  readonly enums: ReadonlySet<string>;
  readonly schemas: ReadonlySet<string>;
}

export type SnapshotFile = MigrationFiles.SnapshotFile;
export const DrizzleKitError = MigrationFiles.DrizzleKitError;
export type DrizzleKitError = MigrationFiles.DrizzleKitError;

const fail = (reason: string): never => {
  throw new DrizzleKitError({ reason });
};

/** drizzle-kit's id for "no parent". */
const originId = "00000000-0000-0000-0000-000000000000";

type Delta =
  | { readonly op: "create"; readonly row: Row }
  | { readonly op: "drop"; readonly key: string }
  | {
      readonly op: "alter" | "rename";
      readonly key: string;
      readonly set: UnknownFields;
    };

interface Parsed {
  readonly folder: string;
  readonly id: string;
  readonly prevIds: ReadonlyArray<string>;
  readonly ddl?: ReadonlyArray<Row>;
  readonly deltas?: ReadonlyArray<Delta>;
}

const isRecord = (u: unknown): u is UnknownFields => P.isObjectOrArray(u) && !Array.isArray(u);

/**
 * Whether a parsed `snapshot.json` was written by drizzle-kit, of any
 * version or dialect.
 */
export const isSnapshot = (u: unknown): boolean =>
  isRecord(u) && P.isString(u.id) && P.isString(u.dialect);

const parse = ({ folder, snapshot: s }: SnapshotFile): Parsed => {
  if (!isRecord(s) || s.dialect !== "postgres") {
    return fail(`${folder}/snapshot.json is not a drizzle-kit Postgres snapshot`);
  }
  const prevIds = Array.isArray(s.prevIds) ? (s.prevIds as Array<string>) : [];
  const id = s.id as string;
  if (Array.isArray(s.deltas)) return { folder, id, prevIds, deltas: s.deltas as Array<Delta> };
  if (Array.isArray(s.ddl)) return { folder, id, prevIds, ddl: s.ddl as Array<Row> };
  return fail(
    `${folder}/snapshot.json is in drizzle-kit's format ${String(s.version)}, from before drizzle-kit 1.0. Run drizzle-kit up to upgrade the folder first.`,
  );
};

// drizzle-kit's identity of each entity type (`createDDL` in drizzle-kit).
const identity = HashMap.fromIterable<string, (r: Row) => ReadonlyArray<unknown>>(
  R.toEntries({
    schemas: (r: Row) => [r.name],
    roles: (r: Row) => [r.name],
    tables: (r: Row) => [r.schema, r.name],
    enums: (r: Row) => [r.schema, r.name],
    sequences: (r: Row) => [r.schema, r.name],
    views: (r: Row) => [r.schema, r.name],
    procedures: (r: Row) => [r.schema, r.name],
    indexes: (r: Row) => [r.schema, r.name],
    privileges: (r: Row) => [r.schema, r.table, r.grantor, r.grantee, r.type],
  }),
);

/** drizzle-kit's key for a row: its entity type and identity, as in a delta's `key`. */
export const keyOf = (row: Row): string =>
  `${row.entityType}\0${jsonText(Option.getOrElse(HashMap.get(identity, row.entityType), () => (r: Row) => [r.schema, r.table, r.name])(row))}`;

class Entities {
  private readonly rows = new Map<string, Row>();
  constructor(rows: ReadonlyArray<Row> = []) {
    for (const row of rows) this.create(row, "base");
  }
  create(row: Row, where: string) {
    const key = keyOf(row);
    const existing = this.rows.get(key);
    if (existing && !Equal.equals(existing, row)) {
      fail(`${where} creates ${row.entityType} ${key.split("\0")[1]}, which already exists`);
    }
    this.rows.set(key, row);
  }
  apply(delta: Delta, where: string) {
    if (delta.op === "create") return this.create(delta.row, where);
    if (delta.op === "drop") return void this.rows.delete(delta.key);
    const row = this.rows.get(delta.key);
    if (!row) return fail(`${where} changes ${delta.key.replace("\0", " ")}, which does not exist`);
    const next = { ...row, ...delta.set } as Row;
    this.rows.delete(delta.key);
    this.create(next, where);
  }
  list = (): ReadonlyArray<Row> => [...this.rows.values()];
}

/**
 * The state after the newest migration in a drizzle-kit migrations folder.
 * Fails with {@link DrizzleKitError} when the history is broken: a missing
 * parent, two unmerged heads, or two migrations that collide.
 */
export const reconstruct = (files: ReadonlyArray<SnapshotFile>): State => {
  const sorted = Arr.sort(
    files,
    Order.mapInput(Order.String, (f: (typeof files)[number]) => f.folder),
  );
  const custom: Array<CustomMigration> = [];
  const kept: Array<SnapshotFile> = [];
  for (const file of sorted) {
    const previous = Arr.last(kept);
    const sql = customSql(file, previous);
    if (Option.isSome(sql)) {
      custom.push({ folder: file.folder, touches: touchedBy(sql.value) });
      // A verbatim copy, id included, would read as a second head: it adds
      // nothing to replay.
      if (Option.exists(previous, (p) => sameJson(file.snapshot, p.snapshot))) continue;
    }
    kept.push(file);
  }
  const snapshots = kept.map(parse);
  if (Arr.isReadonlyArrayEmpty(snapshots))
    return fail("There are no drizzle-kit snapshots to read");
  const byId = new Map(snapshots.map((s) => [s.id, s]));
  const lookup = (id: string, from: string) =>
    byId.get(id) ??
    fail(`The parent ${id} of migration ${from} is missing; restore its folder from git`);
  for (const s of snapshots) {
    for (const id of s.prevIds) if (id !== originId) lookup(id, s.folder);
  }
  const parents = new Set(snapshots.flatMap((s) => s.prevIds));
  const heads = snapshots.filter((s) => !parents.has(s.id));
  if (heads.length !== 1) {
    return fail(
      `The drizzle-kit history has ${heads.length} heads (${heads.map((h) => h.folder).join(", ")}); generate a migration with drizzle-kit to merge them first`,
    );
  }
  const head = Arr.getUnsafe(heads, 0);

  // Every snapshot reachable from `ids`, except those in `known`.
  const historyOf = (ids: ReadonlyArray<string>, from: string, known = new Set<string>()) => {
    const found = new Set<string>();
    const stack = [...ids];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      if (id === originId || found.has(id) || known.has(id)) continue;
      found.add(id);
      stack.push(...lookup(id, from).prevIds);
    }
    return found;
  };

  const chain: Array<readonly [Parsed, ReadonlyArray<Delta>]> = [];
  let s = head;
  while (s.deltas) {
    chain.push([s, s.deltas]);
    const first = s.prevIds[0];
    if (first === undefined || first === originId)
      return fail(`Migration ${s.folder} does not descend from a base snapshot`);
    s = lookup(first, s.folder);
  }
  const state = new Entities(s.ddl);
  for (const [step, deltas] of Arr.reverse(chain)) {
    if (step.prevIds.length > 1) {
      // A merge: replay the other parents' own migrations, oldest folder first.
      const rest = historyOf(
        step.prevIds.slice(1),
        step.folder,
        historyOf(step.prevIds.slice(0, 1), step.folder),
      );
      for (const other of snapshots) {
        if (rest.has(other.id) && other.deltas) {
          for (const d of other.deltas) state.apply(d, `Migration ${other.folder}`);
        }
      }
    }
    for (const d of deltas) state.apply(d, `Migration ${step.folder}`);
  }
  return {
    id: head.id,
    rows: state.list(),
    ...definedKeys({ custom: Arr.isReadonlyArrayNonEmpty(custom) ? custom : undefined }),
  };
};

const sameJson = (a: unknown, b: unknown) => Equal.equals(a, b);

/** A snapshot's entities, without the ids that chain it to the others. */
const contentOf = (snapshot: unknown) => {
  if (!isRecord(snapshot)) return snapshot;
  const { id: _id, prevIds: _prevIds, prevId: _prevId, ...rest } = snapshot;
  return rest;
};

/** SQL with its comments (drizzle-kit's `--> statement-breakpoint` included) removed. */
const stripComments = (sql: string) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

/**
 * The SQL of a custom migration: a folder that runs SQL, but whose snapshot
 * records no change (no deltas, or the same entities as the folder before).
 * `none` for any other folder.
 */
const customSql = (
  file: SnapshotFile,
  previous: Option.Option<SnapshotFile>,
): Option.Option<string> => {
  const sql = file.sql;
  if (sql === undefined || stripComments(sql).trim() === "") return Option.none();
  const s = file.snapshot;
  const custom =
    isRecord(s) && Array.isArray(s.deltas)
      ? Arr.isReadonlyArrayEmpty(s.deltas)
      : Option.exists(previous, (p) => sameJson(contentOf(s), contentOf(p.snapshot)));
  return custom ? Option.some(sql) : Option.none();
};

const identifier = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const qualifiedName = String.raw`${identifier}(?:\s*\.\s*${identifier})?`;

/** An identifier as Postgres folds it: unquoted ones are lower-cased. */
const unquote = (id: string) =>
  id.startsWith('"') ? id.slice(1, -1).replace(/""/g, '"') : id.toLowerCase();

/** `[schema, name]` of a possibly qualified name. */
const splitName = (name: string): readonly [schema: string, name: string] => {
  const parts = (name.match(new RegExp(identifier, "g")) ?? []).map(unquote);
  return parts.length > 1
    ? [Arr.getUnsafe(parts, 0), Arr.getUnsafe(parts, 1)]
    : ["", Arr.getUnsafe(parts, 0)];
};
const nameOf = (name: string) => qualified(...splitName(name));

const notColumns = HashSet.fromIterable([
  "constraint",
  "primary",
  "unique",
  "check",
  "foreign",
  "exclude",
]);

const re = (pattern: string) => new RegExp(`^${pattern}`, "i");

/**
 * What a migration's SQL creates or changes: tables, columns, constraints,
 * indexes, views, enums and schemas. Read with patterns, not a parser, so
 * unusual SQL may be missed; what is missed is still reported as a
 * difference.
 */
export const touchedBy = (sql: string): Touches => {
  const t = {
    tables: new Set<string>(),
    columns: new Set<string>(),
    constraintTables: new Set<string>(),
    indexes: new Set<string>(),
    views: new Set<string>(),
    enums: new Set<string>(),
    schemas: new Set<string>(),
  };
  const statements = stripComments(sql)
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim());
  const rules: ReadonlyArray<readonly [string, (m: RegExpExecArray) => void]> = [
    [
      String.raw`CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(${identifier}) ON (?:ONLY )?(${qualifiedName})`,
      (m) =>
        t.indexes.add(qualified(splitName(Arr.getUnsafe(m, 2))[0], unquote(Arr.getUnsafe(m, 1)))),
    ],
    [
      String.raw`CREATE (?:(?:UNLOGGED|TEMP|TEMPORARY) )?TABLE (?:IF NOT EXISTS )?(${qualifiedName})`,
      (m) => t.tables.add(nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${qualifiedName})`,
      (m) => t.views.add(nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`(?:CREATE|ALTER) TYPE (${qualifiedName})`,
      (m) => t.enums.add(nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`CREATE SCHEMA (?:IF NOT EXISTS )?(${identifier})`,
      (m) => t.schemas.add(unquote(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${qualifiedName}) (.*)$`,
      (m) => {
        const table = nameOf(Arr.getUnsafe(m, 1));
        const actions = Arr.getUnsafe(m, 2);
        if (/\bADD (?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i.test(actions)) {
          t.constraintTables.add(table);
        }
        const columns = new RegExp(
          String.raw`\b(?:ADD (?:COLUMN )?(?:IF NOT EXISTS )?|ALTER (?:COLUMN )?)(${identifier})`,
          "gi",
        );
        for (const c of actions.matchAll(columns)) {
          const column = unquote(Arr.getUnsafe(c, 1));
          if (!HashSet.has(notColumns, column)) t.columns.add(`${table}.${column}`);
        }
      },
    ],
  ];
  for (const s of statements) {
    Option.map(
      Arr.findFirst(rules, ([pattern, apply]) =>
        Option.map(Option.fromNullishOr(re(pattern).exec(s)), (m) => () => apply(m)),
      ),
      (run) => run(),
    );
  }
  return t;
};

// ---------------------------------------------------------------------------
// Comparing with a declaration
// ---------------------------------------------------------------------------

/** How a declaration and drizzle-kit's state compare. */
export type Comparison = MigrationFiles.Comparison;

const pg = Dialect.postgres;

const typeAliases = HashMap.fromIterable<string, string>(
  R.toEntries({
    int: "integer",
    int4: "integer",
    int8: "bigint",
    int2: "smallint",
    bool: "boolean",
    float8: "double precision",
    float4: "real",
    decimal: "numeric",
    timestamptz: "timestamp with time zone",
    timestamp: "timestamp without time zone",
    "timestamp without time zone": "timestamp without time zone",
    timetz: "time with time zone",
    time: "time without time zone",
    varbit: "bit varying",
    varchar: "character varying",
    char: "character",
  }),
);

/** A SQL type, spelled one way: `varchar(8)` and `character varying(8)` are the same. */
export const normalizeType = (type: string): string => {
  const t = type.trim().replace(/"/g, "").replace(/\s+/g, " ").toLowerCase();
  const array = /(\[\])+$/.exec(t)?.[0] ?? "";
  const base = t.slice(0, t.length - array.length).replace(/\s*\(\s*/g, "(");
  const m = /^([a-z0-9_ ]+?)(\(.*\))?$/.exec(base);
  if (!m) return t;
  return `${Option.getOrElse(HashMap.get(typeAliases, Arr.getUnsafe(m, 1)), () => Arr.getUnsafe(m, 1))}${(m[2] ?? "").replace(/\s+/g, "")}${array}`;
};

/** A default expression, spelled one way: `TRUE` and `true`, `'a'::text` and `'a'`. */
export const normalizeDefault = (sql: string): string => {
  let s = sql.trim();
  while (s.startsWith("(") && s.endsWith(")") && balanced(s.slice(1, -1)))
    s = s.slice(1, -1).trim();
  s = s.replace(
    /::(?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_ ]*"?(\(\d+(,\s*\d+)?\))?(\[\])*$/i,
    "",
  );
  if (/^(true|false|null)$/i.test(s)) return s.toLowerCase();
  if (/^-?\d+(\.\d+)?$/.test(s)) return String(Number(s));
  if (/^'-?\d+(\.\d+)?'$/.test(s)) return String(Number(s.slice(1, -1)));
  if (/^'[[{]/.test(s) && s.endsWith("'")) {
    // A JSON literal: jsonb respaces it, so compare it parsed.
    return Option.match(Schema.decodeOption(JsonText)(s.slice(1, -1).replace(/''/g, "'")), {
      onNone: () => s,
      onSome: (json) => `'${Schema.encodeSync(JsonText)(json).replace(/'/g, "''")}'`,
    });
  }
  return s.startsWith("'") ? s : s.toLowerCase();
};

const balanced = (s: string) => {
  let depth = 0;
  for (const c of s) {
    depth += c === "(" ? 1 : c === ")" ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
};

/** For SQL whose spelling can differ while meaning the same: index expressions, WHERE. */
const loose = (sql: string) =>
  sql
    // Postgres casts a literal to the column's type when it stores the expression.
    .replace(/('(?:[^']|'')*')::(?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?(\[\])*/gi, "$1")
    .replace(/[\s"()]/g, "")
    .toLowerCase();

interface Facts {
  readonly tables: Map<string, Map<string, string>>;
  readonly constraints: Map<string, string>;
  /** The table each constraint is on, to skip those of a table missing on one side. */
  readonly constraintTables: Map<string, string>;
  readonly indexes: Map<string, string>;
  readonly enums: Map<string, string>;
  /** Views by name: `"materialized"` for a materialized view, otherwise `""`. */
  readonly views: Map<string, string>;
  readonly schemas: Set<string>;
  readonly extensions: Map<string, string>;
  /** Names of CHECK constraints, whose expressions are not compared. */
  readonly checks: Set<string>;
  /** Generated columns, whose expressions are not compared. */
  readonly generated: Set<string>;
  /** Names of declared raw objects, which may create a constraint or index of that name. */
  readonly raw: Set<string>;
}

const emptyFacts = (): Facts => ({
  tables: new Map(),
  constraints: new Map(),
  constraintTables: new Map(),
  indexes: new Map(),
  enums: new Map(),
  views: new Map(),
  schemas: new Set(),
  extensions: new Map(),
  checks: new Set(),
  generated: new Set(),
  raw: new Set(),
});

/** A name as the comparison spells it: `name` in `public`, `schema.name` elsewhere. */
const qualified = (schema: unknown, name: unknown): string =>
  !P.isString(schema) || schema === "" || schema === "public"
    ? String(name)
    : `${schema}.${String(name)}`;

const setConstraint = (f: Facts, table: string, key: string, value: string) => {
  f.constraints.set(key, value);
  f.constraintTables.set(key, table);
};

const fkAction = (on: string, a: Option.Option<string>) =>
  Option.match(
    Option.filter(a, (x) => x.toLowerCase() !== "no action"),
    { onNone: () => "", onSome: (x) => ` on ${on} ${x.toLowerCase()}` },
  );

/** A foreign key's target and actions, with `NO ACTION` (the default) left out. */
const foreignKeyFact = (
  table: string,
  columns: ReadonlyArray<string>,
  onDelete: Option.Option<string>,
  onUpdate: Option.Option<string>,
) => `${table}${cols(columns)}${fkAction("delete", onDelete)}${fkAction("update", onUpdate)}`;

const columnFact = (
  type: string,
  notNull: boolean,
  def: Option.Option<string>,
  identityKind: false | "byDefault" | "always",
  generated?: string,
) =>
  `${normalizeType(type)}${notNull ? " not null" : ""}${Option.match(def, { onNone: () => "", onSome: (d) => ` default ${normalizeDefault(d)}` })}${identityKind === "always" ? " identity always" : identityKind ? " identity" : ""}${generated ? ` generated ${generated}` : ""}`;

const cols = (names: ReadonlyArray<unknown>) => `(${names.join(", ")})`;

/**
 * An index key, spelled one way: its expression, operator class, `desc`, and
 * its NULLS placement only where it isn't the default for its direction.
 */
const indexKey = (
  expr: string,
  opclass: Option.Option<string>,
  desc: boolean,
  nullsFirst: boolean,
) =>
  `${loose(expr)}${Option.match(Option.filter(opclass, Str.isNonEmpty), { onNone: () => "", onSome: (o) => ` ${o.toLowerCase()}` })}${desc ? " desc" : ""}${nullsFirst === desc ? "" : nullsFirst ? " nulls first" : " nulls last"}`;

/** Parse a declared key: `"col"`, `(expr)`, then an operator class, ASC/DESC and NULLS. */
const declaredIndexKey = (sql: string): string => {
  let rest = sql.trim();
  const n = Option.fromNullishOr(/\s+NULLS\s+(FIRST|LAST)$/i.exec(rest));
  const nulls = Option.map(n, (m) => Arr.getUnsafe(m, 1).toUpperCase() === "FIRST");
  if (Option.isSome(n)) rest = rest.slice(0, n.value.index);
  let desc = false;
  const o = /\s+(ASC|DESC)$/i.exec(rest);
  if (o) {
    desc = Arr.getUnsafe(o, 1).toUpperCase() === "DESC";
    rest = rest.slice(0, o.index);
  }
  const c = Option.fromNullishOr(
    /^(\(.*\)|"[^"]*"|[a-z_][a-z0-9_]*)\s+([a-z_][a-z0-9_.]*)$/is.exec(rest),
  );
  const opclass = Option.map(c, (m) => Arr.getUnsafe(m, 2));
  if (Option.isSome(c)) rest = Arr.getUnsafe(c.value, 1);
  return indexKey(
    rest,
    opclass,
    desc,
    Option.getOrElse(nulls, () => desc),
  );
};

const withFact = (w: Readonly<Record<string, string | number | boolean>> = {}) =>
  Arr.sort(
    R.toEntries(w).map(([k, v]) => `${k}=${String(v)}`),
    Order.String,
  )
    .join(",")
    .toLowerCase();

const indexFact = (
  unique: boolean,
  table: string,
  method: string,
  keys: ReadonlyArray<string>,
  where: Option.Option<string>,
  storage: string,
) =>
  `${unique ? "unique " : ""}on ${table}${method === "btree" ? "" : ` using ${method}`} ${keys.join(",")}${Option.match(Option.filter(where, Str.isNonEmpty), { onNone: () => "", onSome: (w) => ` where ${loose(w)}` })}${storage ? ` with ${storage}` : ""}`;

/** Records one declared object's facts, in the facts a `snapshot.json` state yields. */
type Declare = (
  f: Facts,
  o: Snapshot.ObjectSnapshot,
  name: string,
  unchecked: Array<string>,
) => void;

/** A declared column's fact, as `columnFact` writes the state's. */
const declaredColumnFact = (c: Snapshot.TableSnapshot["definition"]["columns"][number]): string =>
  columnFact(
    c.type,
    c.notNull || c.primaryKey,
    c.generated
      ? Option.none()
      : c.default
        ? Option.some(pg.literal(c.default.value))
        : Option.fromUndefinedOr(c.defaultSql),
    c.identity ? (c.identity.always ? "always" : "byDefault") : c.autoIncrement && "byDefault",
    c.generated?.mode,
  );

/** A table's columns' facts, and the keys and references declared on them. */
const declareColumns = (
  f: Facts,
  t: Snapshot.TableSnapshot,
  name: string,
  columns: Map<string, string>,
): void => {
  const pk: Array<string> = [];
  for (const c of t.definition.columns) {
    if (c.generated) f.generated.add(`${name}.${c.name}`);
    columns.set(c.name, declaredColumnFact(c));
    if (c.primaryKey) pk.push(c.name);
    if (c.unique) setConstraint(f, name, `unique ${name}${cols([c.name])}`, "");
    if (c.references) {
      setConstraint(
        f,
        name,
        `foreign key ${name}${cols([c.name])}`,
        foreignKeyFact(
          qualified(c.references.namespace, c.references.table),
          [c.references.column],
          Option.fromUndefinedOr(c.references.onDelete),
          Option.fromUndefinedOr(c.references.onUpdate),
        ),
      );
    }
  }
  if (Arr.isReadonlyArrayNonEmpty(pk)) setConstraint(f, name, `primary key ${name}`, cols(pk));
};

/** The facts of a table's own constraints. */
const declareConstraints = (
  f: Facts,
  t: Snapshot.TableSnapshot,
  name: string,
  unchecked: Array<string>,
): void => {
  for (const k of t.definition.constraints ?? []) {
    Match.value(k).pipe(
      Match.discriminatorsExhaustive("type")({
        primaryKey: (c) => setConstraint(f, name, `primary key ${name}`, cols(c.columns)),
        unique: (c) =>
          setConstraint(
            f,
            name,
            `unique ${name}${cols(c.columns)}`,
            c.nullsNotDistinct ? "nulls not distinct" : "",
          ),
        foreignKey: (c) =>
          setConstraint(
            f,
            name,
            `foreign key ${name}${cols(c.columns)}`,
            foreignKeyFact(
              qualified(c.references.namespace, c.references.table),
              c.references.columns,
              Option.fromUndefinedOr(c.onDelete),
              Option.fromUndefinedOr(c.onUpdate),
            ),
          ),
        check: (c) => {
          setConstraint(f, name, `check ${c.name} on ${name}`, "");
          f.checks.add(c.name);
        },
        exclude: (c) => {
          unchecked.push(
            `exclusion constraint ${c.name} on ${name}: drizzle-kit does not track it`,
          );
        },
      }),
    );
  }
};

const declareTable: Declare = (f, o, name, unchecked) => {
  const columns = new Map<string, string>();
  const t = o as Snapshot.TableSnapshot;
  declareColumns(f, t, name, columns);
  declareConstraints(f, t, name, unchecked);
  f.tables.set(name, columns);
};

const declareIndex: Declare = (f, o) => {
  const d = o.definition as {
    table: string;
    namespace?: string;
    on: Array<string>;
    unique: boolean;
    where?: string;
    using?: string;
    with?: Record<string, string | number | boolean>;
  };
  f.indexes.set(
    qualified(d.namespace, o.name),
    indexFact(
      d.unique,
      qualified(d.namespace, d.table),
      d.using ?? "btree",
      d.on.map(declaredIndexKey),
      Option.fromUndefinedOr(d.where),
      withFact(d.with),
    ),
  );
};

const declareExtension: Declare = (f, o, _name, unchecked) => {
  const d = o.definition as { schema?: string; version?: string };
  f.extensions.set(o.name, d.schema ?? "");
  if (d.version !== undefined) unchecked.push(`extension ${o.name}: its version is not compared`);
};

const declareOther: Declare = (f, o, name, unchecked) => {
  if (o.kind === "raw") f.raw.add(o.name);
  unchecked.push(`${o.kind} ${name}: drizzle-kit does not track it, so check it exists`);
};

const declaredFacts = (snapshot: Snapshot.Snapshot, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  for (const o of snapshot.objects) {
    const name = qualified(o.namespace, o.name);
    // The migrator creates a schema for whatever is in it, declared or not.
    if (o.namespace !== undefined && o.namespace !== "public") f.schemas.add(o.namespace);
    const declare = Match.value(o.kind).pipe(
      Match.when("table", (): Declare => declareTable),
      Match.when("index", () => declareIndex),
      Match.when(
        "enum",
        (): Declare => (facts) =>
          facts.enums.set(name, (o.definition as EnumDefinition).values.join(", ")),
      ),
      Match.when("view", (): Declare => (facts) => facts.views.set(name, "")),
      Match.when(
        "materializedView",
        (): Declare => (facts) => facts.views.set(name, "materialized"),
      ),
      Match.when("schema", (): Declare => (facts) => facts.schemas.add(o.name)),
      Match.when("extension", () => declareExtension),
      Match.orElse(() => declareOther),
    );
    declare(f, o, name, unchecked);
  }
  return f;
};

const tableOf = (r: Row) => qualified(r.schema, r.table);

const stateFacts = (state: State, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  const of = (type: string) => state.rows.filter((r) => r.entityType === type);

  for (const t of of("tables")) {
    const name = qualified(t.schema, t.name);
    f.tables.set(name, new Map());
    if (t.isRlsEnabled) unchecked.push(`table ${name}: row level security`);
  }
  for (const c of of("columns")) {
    const table = tableOf(c);
    const type = `${c.typeSchema === null || c.typeSchema === undefined ? "" : qualified(c.typeSchema, "")}${String(c.type)}${"[]".repeat(Number(c.dimensions ?? 0))}`;
    const identityKind = !isRecord(c.identity)
      ? false
      : (c.identity as { type?: string }).type === "always"
        ? "always"
        : "byDefault";
    const generated = isRecord(c.generated) ? (c.generated as { type?: string }) : undefined;
    if (generated) f.generated.add(`${table}.${String(c.name)}`);
    const def = Option.liftPredicate(c.default, (d): d is string => P.isString(d) && !generated);
    f.tables
      .get(table)
      ?.set(
        c.name as string,
        columnFact(type, c.notNull === true, def, identityKind, generated?.type ?? undefined),
      );
  }
  for (const pk of of("pks")) {
    const table = tableOf(pk);
    setConstraint(f, table, `primary key ${table}`, cols(pk.columns as Array<string>));
  }
  for (const u of of("uniques")) {
    const table = tableOf(u);
    setConstraint(
      f,
      table,
      `unique ${table}${cols(u.columns as Array<string>)}`,
      u.nullsNotDistinct === true ? "nulls not distinct" : "",
    );
  }
  for (const fk of of("fks")) {
    const table = tableOf(fk);
    setConstraint(
      f,
      table,
      `foreign key ${table}${cols(fk.columns as Array<string>)}`,
      foreignKeyFact(
        qualified(fk.schemaTo, fk.tableTo),
        fk.columnsTo as Array<string>,
        Option.liftPredicate(fk.onDelete, P.isString),
        Option.liftPredicate(fk.onUpdate, P.isString),
      ),
    );
  }
  for (const c of of("checks")) {
    const table = tableOf(c);
    setConstraint(f, table, `check ${String(c.name)} on ${table}`, "");
    f.checks.add(c.name as string);
  }
  for (const i of of("indexes")) {
    const columns = i.columns as Array<{
      value: string;
      isExpression: boolean;
      asc: boolean;
      nullsFirst: boolean;
      opclass: SqlNullable<{ name?: string; default?: boolean }>;
    }>;
    const keys = columns.map((c) => {
      // drizzle-kit keeps an operator class written into sql`...` in the expression.
      const inline = c.isExpression ? /^(.*\S)\s+([a-z_][a-z0-9_]*_ops)$/is.exec(c.value) : null;
      return indexKey(
        inline ? Arr.getUnsafe(inline, 1) : c.isExpression ? `(${c.value})` : c.value,
        c.opclass && !c.opclass.default
          ? Option.fromUndefinedOr(c.opclass.name)
          : Option.map(Option.fromNullishOr(inline), (m) => Arr.getUnsafe(m, 2)),
        !c.asc,
        c.nullsFirst,
      );
    });
    const name = qualified(i.schema, i.name);
    if (columns.some((c) => c.opclass && !c.opclass.default && !c.opclass.name)) {
      unchecked.push(`index ${name}: operator classes`);
    }
    const storage = P.isString(i.with) ? i.with.replace(/\s/g, "").toLowerCase() : "";
    f.indexes.set(
      name,
      indexFact(
        i.isUnique === true,
        tableOf(i),
        P.isString(i.method) ? i.method : "btree",
        keys,
        Option.liftPredicate(i.where, P.isString),
        Arr.sort(storage.split(",").filter(Boolean), Order.String).join(","),
      ),
    );
  }
  for (const e of of("enums")) {
    f.enums.set(qualified(e.schema, e.name), (e.values as Array<string>).join(", "));
  }
  for (const e of of("extensions")) f.extensions.set(e.name as string, e.schema as string);
  for (const v of of("views")) {
    f.views.set(qualified(v.schema, v.name), v.materialized === true ? "materialized" : "");
  }
  for (const r of of("schemas")) if (r.name !== "public") f.schemas.add(r.name as string);
  for (const type of ["sequences", "roles", "policies", "privileges", "procedures"]) {
    for (const r of of(type)) {
      unchecked.push(`${type.replace(/s$/, "")} ${String(r.name ?? r.grantee)}: not modelled`);
    }
  }
  return f;
};

const compareMaps = (
  what: string,
  declared: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
  out: Array<string>,
  /** Keys already reported another way, such as the constraints of a missing table. */
  skip: (key: string, value: string) => boolean = () => false,
) => {
  for (const [k, v] of declared) {
    if (skip(k, v)) continue;
    const a = actual.get(k);
    if (a === undefined) out.push(`${what}${k}: declared, but not in the database`);
    else if (a !== v) out.push(`${what}${k}: declared ${v || "as is"}, but the database has ${a}`);
  }
  for (const [k, a] of actual) {
    if (skip(k, a)) continue;
    if (!declared.has(k))
      out.push(`${what}${k}: in the database${a ? ` (${a})` : ""}, but not declared`);
  }
};

const schemas = (from: Set<string>) => new Map([...from].map((v) => [v, ""]));

/**
 * Compare a declaration, as `Snapshot.fromDatabase` renders it for Postgres,
 * with the state drizzle-kit left, in every schema. Names, types,
 * nullability, defaults, constraints, indexes, enum values and schemas must
 * match; view bodies, CHECK and generated expressions are compared by name
 * only, and what either side cannot describe is listed in `unchecked`.
 */
export const compare = (declared: Snapshot.Snapshot, state: State): Comparison => {
  const unchecked: Array<string> = [];
  const differences: Array<string> = [];
  const d = declaredFacts(declared, unchecked);
  const s = stateFacts(state, unchecked);
  const oneSided = new Set<string>();
  for (const name of new Set([...d.tables.keys(), ...s.tables.keys()])) {
    const dc = d.tables.get(name);
    const sc = s.tables.get(name);
    if (!sc) differences.push(`table ${name}: declared, but not in the database`);
    else if (!dc) differences.push(`table ${name}: in the database, but not declared`);
    else compareMaps(`column ${name}.`, dc, sc, differences);
    if (!sc || !dc) oneSided.add(name);
  }
  // A raw object's own constraint or index is in the database but not declared.
  const ownedByRaw = (name: string) => d.raw.has(name.slice(name.lastIndexOf(".") + 1));
  compareMaps(
    "",
    d.constraints,
    s.constraints,
    differences,
    (k) =>
      oneSided.has(d.constraintTables.get(k) ?? s.constraintTables.get(k) ?? "") ||
      (!d.constraints.has(k) && ownedByRaw(/^check (\S+) on /.exec(k)?.[1] ?? "")),
  );
  compareMaps(
    "index ",
    d.indexes,
    s.indexes,
    differences,
    (k, v) =>
      oneSided.has(/^(?:unique )?on (\S+)/.exec(v)?.[1] ?? "") ||
      (!d.indexes.has(k) && ownedByRaw(k)),
  );
  compareMaps("enum ", d.enums, s.enums, differences);
  compareMaps("view ", d.views, s.views, differences);
  compareMaps("schema ", schemas(d.schemas), schemas(s.schemas), differences);
  if (state.extensions) {
    // An extension declared without a schema may be in any.
    const actual = new Map(
      [...s.extensions].map(([name, schema]) => [
        name,
        d.extensions.get(name) === "" ? "" : schema,
      ]),
    );
    compareMaps("extension ", d.extensions, actual, differences);
  } else {
    for (const name of d.extensions.keys()) {
      unchecked.push(`extension ${name}: drizzle-kit does not track it, so check it exists`);
    }
  }
  const checks = [...d.checks].filter((name) => s.checks.has(name));
  if (Arr.isReadonlyArrayNonEmpty(checks))
    unchecked.push(`checks (${checks.join(", ")}): expressions are not compared`);
  const generated = [...d.generated].filter((name) => s.generated.has(name));
  if (Arr.isReadonlyArrayNonEmpty(generated))
    unchecked.push(`generated columns (${generated.join(", ")}): expressions are not compared`);
  if (d.views.size > 0)
    unchecked.push(`views (${[...d.views.keys()].join(", ")}): bodies are not compared`);
  const customs = state.custom;
  if (!customs || Arr.isReadonlyArrayEmpty(customs)) return { differences, unchecked };
  // What a custom migration set up is in the database but in no snapshot:
  // a declaration that has it differs from the replayed state only there.
  const customOf = (subject: string) =>
    customs.find(({ touches: t }) => {
      const [kind, ...rest] = subject.split(" ");
      const name = rest.join(" ");
      return Match.value(kind).pipe(
        Match.when("table", () => t.tables.has(name)),
        Match.when(
          "column",
          () => t.columns.has(name) || t.tables.has(name.slice(0, name.lastIndexOf("."))),
        ),
        Match.when("index", () => t.indexes.has(name)),
        Match.when("enum", () => t.enums.has(name)),
        Match.when("view", () => t.views.has(name)),
        Match.when("schema", () => t.schemas.has(name)),
        Match.orElse(() => {
          const table = d.constraintTables.get(subject) ?? s.constraintTables.get(subject);
          return table !== undefined && (t.constraintTables.has(table) || t.tables.has(table));
        }),
      );
    });
  const kept: Array<string> = [];
  for (const difference of differences) {
    const m = /^(.*?): declared\b/.exec(difference);
    const custom = m ? customOf(Arr.getUnsafe(m, 1)) : undefined;
    if (custom) {
      unchecked.push(
        `${difference}; drizzle-kit custom migration ${custom.folder} sets it up without recording it in a snapshot, so check it there`,
      );
    } else {
      kept.push(difference);
    }
  }
  return { differences: kept, unchecked };
};
