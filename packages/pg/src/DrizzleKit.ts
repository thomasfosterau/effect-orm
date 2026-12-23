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
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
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
  readonly tables: HashSet.HashSet<string>;
  /** `table.column`. */
  readonly columns: HashSet.HashSet<string>;
  /** Tables it adds constraints to. */
  readonly constraintTables: HashSet.HashSet<string>;
  readonly indexes: HashSet.HashSet<string>;
  readonly views: HashSet.HashSet<string>;
  readonly enums: HashSet.HashSet<string>;
  readonly schemas: HashSet.HashSet<string>;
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
export const isSnapshot = (u: unknown): u is { readonly id: string; readonly dialect: string } =>
  isRecord(u) && P.isString(u.id) && P.isString(u.dialect);

const parse = ({ folder, snapshot: s }: SnapshotFile): Parsed => {
  if (!isRecord(s) || s.dialect !== "postgres") {
    return fail(`${folder}/snapshot.json is not a drizzle-kit Postgres snapshot`);
  }
  // SAFETY: drizzle-kit writes `prevIds` as an array of snapshot ids.
  const prevIds = Array.isArray(s.prevIds) ? (s.prevIds as Array<string>) : [];
  const id = String(s.id);
  if (Array.isArray(s.deltas)) {
    // SAFETY: a format 9 `diff` snapshot's `deltas` are drizzle-kit's entity changes.
    return { folder, id, prevIds, deltas: s.deltas as Array<Delta> };
  }
  if (Array.isArray(s.ddl)) {
    // SAFETY: a format 9 `base` snapshot's `ddl` holds one row per entity.
    return { folder, id, prevIds, ddl: s.ddl as Array<Row> };
  }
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
  private readonly rows = MutableHashMap.empty<string, Row>();
  constructor(rows: ReadonlyArray<Row> = []) {
    Arr.forEach(rows, (row) => this.create(row, "base"));
  }
  create(row: Row, where: string) {
    const key = keyOf(row);
    const existing = MutableHashMap.get(this.rows, key);
    if (Option.isSome(existing) && !Equal.equals(existing.value, row)) {
      fail(`${where} creates ${row.entityType} ${key.split("\0")[1]}, which already exists`);
    }
    MutableHashMap.set(this.rows, key, row);
  }
  apply(delta: Delta, where: string) {
    if (delta.op === "create") return this.create(delta.row, where);
    if (delta.op === "drop") return void MutableHashMap.remove(this.rows, delta.key);
    const row = MutableHashMap.get(this.rows, delta.key);
    if (Option.isNone(row))
      return fail(`${where} changes ${delta.key.replace("\0", " ")}, which does not exist`);
    // SAFETY: an `alter` delta's `set` holds columns of the row's own entity type.
    const next = { ...row.value, ...delta.set } as Row;
    MutableHashMap.remove(this.rows, delta.key);
    this.create(next, where);
  }
  list = (): ReadonlyArray<Row> => [...MutableHashMap.values(this.rows)];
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
  Arr.forEach(sorted, (file) => {
    const previous = Arr.last(kept);
    const sql = customSql(file, previous);
    if (Option.isSome(sql)) {
      custom.push({ folder: file.folder, touches: touchedBy(sql.value) });
      // A verbatim copy, id included, would read as a second head: it adds
      // nothing to replay.
      if (Option.exists(previous, (p) => sameJson(file.snapshot, p.snapshot))) return;
    }
    kept.push(file);
  });
  const snapshots = kept.map(parse);
  if (Arr.isReadonlyArrayEmpty(snapshots))
    return fail("There are no drizzle-kit snapshots to read");
  const byId = MutableHashMap.fromIterable(snapshots.map((s) => [s.id, s] as const));
  const lookup = (id: string, from: string) =>
    Option.getOrElse(MutableHashMap.get(byId, id), () =>
      fail(`The parent ${id} of migration ${from} is missing; restore its folder from git`),
    );
  Arr.forEach(snapshots, (s) =>
    Arr.forEach(s.prevIds, (id) => {
      if (id !== originId) lookup(id, s.folder);
    }),
  );
  const parents = HashSet.fromIterable(snapshots.flatMap((s) => s.prevIds));
  const heads = snapshots.filter((s) => !HashSet.has(parents, s.id));
  if (heads.length !== 1) {
    return fail(
      `The drizzle-kit history has ${heads.length} heads (${heads.map((h) => h.folder).join(", ")}); generate a migration with drizzle-kit to merge them first`,
    );
  }
  const head = Arr.getUnsafe(heads, 0);

  // Every snapshot reachable from `ids`, except those in `known`.
  const historyOf = (
    ids: ReadonlyArray<string>,
    from: string,
    known = MutableHashSet.empty<string>(),
  ) => {
    const found = MutableHashSet.empty<string>();
    const visit = (id: string): void => {
      if (id === originId || MutableHashSet.has(found, id) || MutableHashSet.has(known, id)) return;
      MutableHashSet.add(found, id);
      Arr.forEach(lookup(id, from).prevIds, visit);
    };
    Arr.forEach(ids, visit);
    return found;
  };

  // The diff snapshots from the head back to the base snapshot they descend from.
  const chain: Array<readonly [Parsed, ReadonlyArray<Delta>]> = [];
  const baseOf = (s: Parsed): Parsed => {
    if (!s.deltas) return s;
    chain.push([s, s.deltas]);
    const first = s.prevIds[0];
    if (first === undefined || first === originId)
      return fail(`Migration ${s.folder} does not descend from a base snapshot`);
    return baseOf(lookup(first, s.folder));
  };
  const base = baseOf(head);
  const state = new Entities(base.ddl);
  const replay = (snapshot: Parsed, deltas: ReadonlyArray<Delta>) =>
    Arr.forEach(deltas, (d) => state.apply(d, `Migration ${snapshot.folder}`));
  Arr.forEach(Arr.reverse(chain), ([step, deltas]) => {
    if (step.prevIds.length > 1) {
      // A merge: replay the other parents' own migrations, oldest folder first.
      const rest = historyOf(
        step.prevIds.slice(1),
        step.folder,
        historyOf(step.prevIds.slice(0, 1), step.folder),
      );
      Arr.forEach(snapshots, (other) => {
        if (MutableHashSet.has(rest, other.id) && other.deltas) replay(other, other.deltas);
      });
    }
    replay(step, deltas);
  });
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
    tables: MutableHashSet.empty<string>(),
    columns: MutableHashSet.empty<string>(),
    constraintTables: MutableHashSet.empty<string>(),
    indexes: MutableHashSet.empty<string>(),
    views: MutableHashSet.empty<string>(),
    enums: MutableHashSet.empty<string>(),
    schemas: MutableHashSet.empty<string>(),
  };
  const statements = stripComments(sql)
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim());
  const rules: ReadonlyArray<readonly [string, (m: RegExpExecArray) => void]> = [
    [
      String.raw`CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(${identifier}) ON (?:ONLY )?(${qualifiedName})`,
      (m) =>
        MutableHashSet.add(
          t.indexes,
          qualified(splitName(Arr.getUnsafe(m, 2))[0], unquote(Arr.getUnsafe(m, 1))),
        ),
    ],
    [
      String.raw`CREATE (?:(?:UNLOGGED|TEMP|TEMPORARY) )?TABLE (?:IF NOT EXISTS )?(${qualifiedName})`,
      (m) => MutableHashSet.add(t.tables, nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${qualifiedName})`,
      (m) => MutableHashSet.add(t.views, nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`(?:CREATE|ALTER) TYPE (${qualifiedName})`,
      (m) => MutableHashSet.add(t.enums, nameOf(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`CREATE SCHEMA (?:IF NOT EXISTS )?(${identifier})`,
      (m) => MutableHashSet.add(t.schemas, unquote(Arr.getUnsafe(m, 1))),
    ],
    [
      String.raw`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${qualifiedName}) (.*)$`,
      (m) => {
        const table = nameOf(Arr.getUnsafe(m, 1));
        const actions = Arr.getUnsafe(m, 2);
        if (/\bADD (?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i.test(actions)) {
          MutableHashSet.add(t.constraintTables, table);
        }
        const columns = new RegExp(
          String.raw`\b(?:ADD (?:COLUMN )?(?:IF NOT EXISTS )?|ALTER (?:COLUMN )?)(${identifier})`,
          "gi",
        );
        Arr.forEach([...actions.matchAll(columns)], (c) => {
          const column = unquote(Arr.getUnsafe(c, 1));
          if (!HashSet.has(notColumns, column)) MutableHashSet.add(t.columns, `${table}.${column}`);
        });
      },
    ],
  ];
  Arr.forEach(statements, (s) =>
    Option.map(
      Arr.findFirst(rules, ([pattern, apply]) =>
        Option.map(Option.fromNullishOr(re(pattern).exec(s)), (m) => () => apply(m)),
      ),
      (run) => run(),
    ),
  );
  return R.map(t, (names) => HashSet.fromIterable(names));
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

const unwrapped = (s: string): string =>
  s.startsWith("(") && s.endsWith(")") && balanced(s.slice(1, -1))
    ? unwrapped(s.slice(1, -1).trim())
    : s;

/** A default expression, spelled one way: `TRUE` and `true`, `'a'::text` and `'a'`. */
export const normalizeDefault = (sql: string): string => {
  let s = unwrapped(sql.trim());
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
  const end = Arr.reduce(Str.split(s, ""), 0, (depth, c) =>
    depth < 0 ? depth : depth + (c === "(" ? 1 : c === ")" ? -1 : 0),
  );
  return end === 0;
};

/** For SQL whose spelling can differ while meaning the same: index expressions, WHERE. */
const loose = (sql: string) =>
  sql
    // Postgres casts a literal to the column's type when it stores the expression.
    .replace(/('(?:[^']|'')*')::(?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?(\[\])*/gi, "$1")
    .replace(/[\s"()]/g, "")
    .toLowerCase();

type Names = MutableHashSet.MutableHashSet<string>;
type ByName = MutableHashMap.MutableHashMap<string, string>;

interface Facts {
  readonly tables: MutableHashMap.MutableHashMap<string, ByName>;
  readonly constraints: ByName;
  /** The table each constraint is on, to skip those of a table missing on one side. */
  readonly constraintTables: ByName;
  readonly indexes: ByName;
  readonly enums: ByName;
  /** Views by name: `"materialized"` for a materialized view, otherwise `""`. */
  readonly views: ByName;
  readonly schemas: Names;
  readonly extensions: ByName;
  /** Names of CHECK constraints, whose expressions are not compared. */
  readonly checks: Names;
  /** Generated columns, whose expressions are not compared. */
  readonly generated: Names;
  /** Names of declared raw objects, which may create a constraint or index of that name. */
  readonly raw: Names;
}

const emptyFacts = (): Facts => ({
  tables: MutableHashMap.empty(),
  constraints: MutableHashMap.empty(),
  constraintTables: MutableHashMap.empty(),
  indexes: MutableHashMap.empty(),
  enums: MutableHashMap.empty(),
  views: MutableHashMap.empty(),
  schemas: MutableHashSet.empty(),
  extensions: MutableHashMap.empty(),
  checks: MutableHashSet.empty(),
  generated: MutableHashSet.empty(),
  raw: MutableHashSet.empty(),
});

/** A name as the comparison spells it: `name` in `public`, `schema.name` elsewhere. */
const qualified = (schema: unknown, name: unknown): string =>
  !P.isString(schema) || schema === "" || schema === "public"
    ? String(name)
    : `${schema}.${String(name)}`;

const setConstraint = (f: Facts, table: string, key: string, value: string) => {
  MutableHashMap.set(f.constraints, key, value);
  MutableHashMap.set(f.constraintTables, key, table);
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
  columns: ByName,
): void => {
  const pk: Array<string> = [];
  Arr.forEach(t.definition.columns, (c) => {
    if (c.generated) MutableHashSet.add(f.generated, `${name}.${c.name}`);
    MutableHashMap.set(columns, c.name, declaredColumnFact(c));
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
  });
  if (Arr.isReadonlyArrayNonEmpty(pk)) setConstraint(f, name, `primary key ${name}`, cols(pk));
};

/** The facts of a table's own constraints. */
const declareConstraints = (
  f: Facts,
  t: Snapshot.TableSnapshot,
  name: string,
  unchecked: Array<string>,
): void => {
  Arr.forEach(t.definition.constraints ?? [], (k) => {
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
          MutableHashSet.add(f.checks, c.name);
        },
        exclude: (c) => {
          unchecked.push(
            `exclusion constraint ${c.name} on ${name}: drizzle-kit does not track it`,
          );
        },
      }),
    );
  });
};

const declareTable: Declare = (f, o, name, unchecked) => {
  const columns: ByName = MutableHashMap.empty();
  // SAFETY: `declareTable` is only called for objects of kind `table`.
  const t = o as Snapshot.TableSnapshot;
  declareColumns(f, t, name, columns);
  declareConstraints(f, t, name, unchecked);
  MutableHashMap.set(f.tables, name, columns);
};

const declareIndex: Declare = (f, o) => {
  // SAFETY: `declareIndex` is only called for objects of kind `index`, whose definition is an
  // `IndexDefinition`.
  const d = o.definition as {
    table: string;
    namespace?: string;
    on: Array<string>;
    unique: boolean;
    where?: string;
    using?: string;
    with?: Record<string, string | number | boolean>;
  };
  MutableHashMap.set(
    f.indexes,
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
  // SAFETY: `declareExtension` is only called for objects of kind `extension`.
  const d = o.definition as { schema?: string; version?: string };
  MutableHashMap.set(f.extensions, o.name, d.schema ?? "");
  if (d.version !== undefined) unchecked.push(`extension ${o.name}: its version is not compared`);
};

const declareOther: Declare = (f, o, name, unchecked) => {
  if (o.kind === "raw") MutableHashSet.add(f.raw, o.name);
  unchecked.push(`${o.kind} ${name}: drizzle-kit does not track it, so check it exists`);
};

const declaredFacts = (snapshot: Snapshot.Snapshot, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  Arr.forEach(snapshot.objects, (o) => {
    const name = qualified(o.namespace, o.name);
    // The migrator creates a schema for whatever is in it, declared or not.
    if (o.namespace !== undefined && o.namespace !== "public")
      MutableHashSet.add(f.schemas, o.namespace);
    const declare = Match.value(o.kind).pipe(
      Match.when("table", (): Declare => declareTable),
      Match.when("index", () => declareIndex),
      Match.when(
        "enum",
        (): Declare => (facts) =>
          // SAFETY: an `enum` object's definition is an `EnumDefinition`.
          MutableHashMap.set(facts.enums, name, (o.definition as EnumDefinition).values.join(", ")),
      ),
      Match.when("view", (): Declare => (facts) => MutableHashMap.set(facts.views, name, "")),
      Match.when(
        "materializedView",
        (): Declare => (facts) => MutableHashMap.set(facts.views, name, "materialized"),
      ),
      Match.when("schema", (): Declare => (facts) => MutableHashSet.add(facts.schemas, o.name)),
      Match.when("extension", () => declareExtension),
      Match.orElse(() => declareOther),
    );
    declare(f, o, name, unchecked);
  });
  return f;
};

const tableOf = (r: Row) => qualified(r.schema, r.table);

const stateFacts = (state: State, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  const of = (type: string) => state.rows.filter((r) => r.entityType === type);

  Arr.forEach(of("tables"), (t) => {
    const name = qualified(t.schema, t.name);
    MutableHashMap.set(f.tables, name, MutableHashMap.empty());
    if (t.isRlsEnabled) unchecked.push(`table ${name}: row level security`);
  });
  Arr.forEach(of("columns"), (c) => {
    const table = tableOf(c);
    const type = `${c.typeSchema === null || c.typeSchema === undefined ? "" : qualified(c.typeSchema, "")}${String(c.type)}${"[]".repeat(Number(c.dimensions ?? 0))}`;
    // SAFETY: drizzle-kit writes a column's `identity` as `{ type: "always" | "byDefault", ... }`.
    const identityKind = !isRecord(c.identity)
      ? false
      : (c.identity as { type?: string }).type === "always"
        ? "always"
        : "byDefault";
    // SAFETY: drizzle-kit writes a column's `generated` as `{ type: "stored" | "virtual", as }`.
    const generated = isRecord(c.generated) ? (c.generated as { type?: string }) : undefined;
    if (generated) MutableHashSet.add(f.generated, `${table}.${String(c.name)}`);
    const def = Option.liftPredicate(c.default, (d): d is string => P.isString(d) && !generated);
    Option.map(MutableHashMap.get(f.tables, table), (columns) =>
      MutableHashMap.set(
        columns,
        String(c.name),
        columnFact(type, c.notNull === true, def, identityKind, generated?.type ?? undefined),
      ),
    );
  });
  Arr.forEach(of("pks"), (pk) => {
    const table = tableOf(pk);
    // SAFETY: drizzle-kit writes a primary key's `columns` as an array of column names.
    setConstraint(f, table, `primary key ${table}`, cols(pk.columns as Array<string>));
  });
  Arr.forEach(of("uniques"), (u) => {
    const table = tableOf(u);
    setConstraint(
      f,
      table,
      // SAFETY: drizzle-kit writes a unique constraint's `columns` as an array of column names.
      `unique ${table}${cols(u.columns as Array<string>)}`,
      u.nullsNotDistinct === true ? "nulls not distinct" : "",
    );
  });
  Arr.forEach(of("fks"), (fk) => {
    const table = tableOf(fk);
    setConstraint(
      f,
      table,
      // SAFETY: drizzle-kit writes a foreign key's `columns` as an array of column names.
      `foreign key ${table}${cols(fk.columns as Array<string>)}`,
      foreignKeyFact(
        qualified(fk.schemaTo, fk.tableTo),
        // SAFETY: drizzle-kit writes a foreign key's `columnsTo` as an array of column names.
        fk.columnsTo as Array<string>,
        Option.liftPredicate(fk.onDelete, P.isString),
        Option.liftPredicate(fk.onUpdate, P.isString),
      ),
    );
  });
  Arr.forEach(of("checks"), (c) => {
    const table = tableOf(c);
    setConstraint(f, table, `check ${String(c.name)} on ${table}`, "");
    MutableHashSet.add(f.checks, String(c.name));
  });
  Arr.forEach(of("indexes"), (i) => {
    // SAFETY: drizzle-kit writes an index's `columns` in this shape.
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
    MutableHashMap.set(
      f.indexes,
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
  });
  Arr.forEach(of("enums"), (e) => {
    MutableHashMap.set(
      f.enums,
      qualified(e.schema, e.name),
      // SAFETY: drizzle-kit writes an enum's `values` as an array of strings.
      (e.values as Array<string>).join(", "),
    );
  });
  Arr.forEach(of("extensions"), (e) => {
    MutableHashMap.set(f.extensions, String(e.name), String(e.schema));
  });
  Arr.forEach(of("views"), (v) => {
    MutableHashMap.set(
      f.views,
      qualified(v.schema, v.name),
      v.materialized === true ? "materialized" : "",
    );
  });
  Arr.forEach(of("schemas"), (r) => {
    if (r.name !== "public") MutableHashSet.add(f.schemas, String(r.name));
  });
  Arr.forEach(["sequences", "roles", "policies", "privileges", "procedures"], (type) => {
    Arr.forEach(of(type), (r) => {
      unchecked.push(`${type.replace(/s$/, "")} ${String(r.name ?? r.grantee)}: not modelled`);
    });
  });
  return f;
};

const compareMaps = (
  what: string,
  declared: ByName,
  actual: ByName,
  out: Array<string>,
  /** Keys already reported another way, such as the constraints of a missing table. */
  skip: (key: string, value: string) => boolean = () => false,
) => {
  Arr.forEach(declared, ([k, v]) => {
    if (skip(k, v)) return;
    Option.match(MutableHashMap.get(actual, k), {
      onNone: () => out.push(`${what}${k}: declared, but not in the database`),
      onSome: (a) =>
        a !== v && out.push(`${what}${k}: declared ${v || "as is"}, but the database has ${a}`),
    });
  });
  Arr.forEach(actual, ([k, a]) => {
    if (skip(k, a)) return;
    if (!MutableHashMap.has(declared, k))
      out.push(`${what}${k}: in the database${a ? ` (${a})` : ""}, but not declared`);
  });
};

const schemas = (from: Names): ByName =>
  MutableHashMap.fromIterable(Arr.map([...from], (v) => [v, ""] as const));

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
  const oneSided = MutableHashSet.empty<string>();
  const tableNames = MutableHashSet.fromIterable([
    ...MutableHashMap.keys(d.tables),
    ...MutableHashMap.keys(s.tables),
  ]);
  Arr.forEach(tableNames, (name) => {
    const dc = MutableHashMap.get(d.tables, name);
    const sc = MutableHashMap.get(s.tables, name);
    if (Option.isNone(sc)) differences.push(`table ${name}: declared, but not in the database`);
    else if (Option.isNone(dc))
      differences.push(`table ${name}: in the database, but not declared`);
    else compareMaps(`column ${name}.`, dc.value, sc.value, differences);
    if (Option.isNone(sc) || Option.isNone(dc)) MutableHashSet.add(oneSided, name);
  });
  const constraintTable = (k: string) =>
    Option.orElse(MutableHashMap.get(d.constraintTables, k), () =>
      MutableHashMap.get(s.constraintTables, k),
    );
  // A raw object's own constraint or index is in the database but not declared.
  const ownedByRaw = (name: string) =>
    MutableHashSet.has(d.raw, name.slice(name.lastIndexOf(".") + 1));
  compareMaps(
    "",
    d.constraints,
    s.constraints,
    differences,
    (k) =>
      Option.exists(constraintTable(k), (table) => MutableHashSet.has(oneSided, table)) ||
      (!MutableHashMap.has(d.constraints, k) && ownedByRaw(/^check (\S+) on /.exec(k)?.[1] ?? "")),
  );
  compareMaps(
    "index ",
    d.indexes,
    s.indexes,
    differences,
    (k, v) =>
      MutableHashSet.has(oneSided, /^(?:unique )?on (\S+)/.exec(v)?.[1] ?? "") ||
      (!MutableHashMap.has(d.indexes, k) && ownedByRaw(k)),
  );
  compareMaps("enum ", d.enums, s.enums, differences);
  compareMaps("view ", d.views, s.views, differences);
  compareMaps("schema ", schemas(d.schemas), schemas(s.schemas), differences);
  if (state.extensions) {
    // An extension declared without a schema may be in any.
    const actual: ByName = MutableHashMap.fromIterable(
      Arr.map(
        [...s.extensions],
        ([name, schema]) =>
          [
            name,
            Option.contains(MutableHashMap.get(d.extensions, name), "") ? "" : schema,
          ] as const,
      ),
    );
    compareMaps("extension ", d.extensions, actual, differences);
  } else {
    Arr.forEach(MutableHashMap.keys(d.extensions), (name) => {
      unchecked.push(`extension ${name}: drizzle-kit does not track it, so check it exists`);
    });
  }
  const checks = [...d.checks].filter((name) => MutableHashSet.has(s.checks, name));
  if (Arr.isReadonlyArrayNonEmpty(checks))
    unchecked.push(`checks (${checks.join(", ")}): expressions are not compared`);
  const generated = [...d.generated].filter((name) => MutableHashSet.has(s.generated, name));
  if (Arr.isReadonlyArrayNonEmpty(generated))
    unchecked.push(`generated columns (${generated.join(", ")}): expressions are not compared`);
  if (!MutableHashMap.isEmpty(d.views))
    unchecked.push(
      `views (${[...MutableHashMap.keys(d.views)].join(", ")}): bodies are not compared`,
    );
  const customs = state.custom;
  if (!customs || Arr.isReadonlyArrayEmpty(customs)) return { differences, unchecked };
  // What a custom migration set up is in the database but in no snapshot:
  // a declaration that has it differs from the replayed state only there.
  const customOf = (subject: string) =>
    customs.find(({ touches: t }) => {
      const [kind, ...rest] = subject.split(" ");
      const name = rest.join(" ");
      return Match.value(kind).pipe(
        Match.when("table", () => HashSet.has(t.tables, name)),
        Match.when(
          "column",
          () =>
            HashSet.has(t.columns, name) ||
            HashSet.has(t.tables, name.slice(0, name.lastIndexOf("."))),
        ),
        Match.when("index", () => HashSet.has(t.indexes, name)),
        Match.when("enum", () => HashSet.has(t.enums, name)),
        Match.when("view", () => HashSet.has(t.views, name)),
        Match.when("schema", () => HashSet.has(t.schemas, name)),
        Match.orElse(() => {
          return Option.exists(
            constraintTable(subject),
            (table) => HashSet.has(t.constraintTables, table) || HashSet.has(t.tables, table),
          );
        }),
      );
    });
  const kept: Array<string> = [];
  Arr.forEach(differences, (difference) => {
    const m = /^(.*?): declared\b/.exec(difference);
    const custom = m ? customOf(Arr.getUnsafe(m, 1)) : undefined;
    if (custom) {
      unchecked.push(
        `${difference}; drizzle-kit custom migration ${custom.folder} sets it up without recording it in a snapshot, so check it there`,
      );
    } else {
      kept.push(difference);
    }
  });
  return { differences: kept, unchecked };
};
