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
import { Dialect, type Snapshot } from "@thomasfosterau/effect-orm";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import type { EnumDefinition } from "./Type.ts";

/** One drizzle-kit entity: a table, column, index, constraint, enum, view... */
export interface Row {
  readonly entityType: string;
  readonly [field: string]: unknown;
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
      readonly set: Record<string, unknown>;
    };

interface Parsed {
  readonly folder: string;
  readonly id: string;
  readonly prevIds: ReadonlyArray<string>;
  readonly ddl?: ReadonlyArray<Row>;
  readonly deltas?: ReadonlyArray<Delta>;
}

const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

/**
 * Whether a parsed `snapshot.json` was written by drizzle-kit, of any
 * version or dialect.
 */
export const isSnapshot = (u: unknown): boolean =>
  isRecord(u) && typeof u.id === "string" && typeof u.dialect === "string";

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
const identity: Record<string, (r: Row) => ReadonlyArray<unknown>> = {
  schemas: (r) => [r.name],
  roles: (r) => [r.name],
  tables: (r) => [r.schema, r.name],
  enums: (r) => [r.schema, r.name],
  sequences: (r) => [r.schema, r.name],
  views: (r) => [r.schema, r.name],
  procedures: (r) => [r.schema, r.name],
  indexes: (r) => [r.schema, r.name],
  privileges: (r) => [r.schema, r.table, r.grantor, r.grantee, r.type],
};

/** drizzle-kit's key for a row: its entity type and identity, as in a delta's `key`. */
export const keyOf = (row: Row): string =>
  `${row.entityType}\0${JSON.stringify((identity[row.entityType] ?? ((r) => [r.schema, r.table, r.name]))(row))}`;

class Entities {
  private readonly rows = new Map<string, Row>();
  constructor(rows: ReadonlyArray<Row> = []) {
    for (const row of rows) this.create(row, "base");
  }
  create(row: Row, where: string) {
    const key = keyOf(row);
    const existing = this.rows.get(key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(row)) {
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
  const snapshots = [...files].sort((a, b) => (a.folder < b.folder ? -1 : 1)).map(parse);
  if (snapshots.length === 0) return fail("There are no drizzle-kit snapshots to read");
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
  const head = heads[0]!;

  // Every snapshot reachable from `ids`, except those in `known`.
  const historyOf = (ids: ReadonlyArray<string>, from: string, known = new Set<string>()) => {
    const found = new Set<string>();
    const stack = [...ids];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === originId || found.has(id) || known.has(id)) continue;
      found.add(id);
      stack.push(...lookup(id, from).prevIds);
    }
    return found;
  };

  const chain: Array<Parsed> = [];
  let s = head;
  while (s.deltas) {
    chain.push(s);
    const first = s.prevIds[0];
    if (first === undefined || first === originId)
      return fail(`Migration ${s.folder} does not descend from a base snapshot`);
    s = lookup(first, s.folder);
  }
  const state = new Entities(s.ddl);
  for (const step of chain.reverse()) {
    if (step.prevIds.length > 1) {
      // A merge: replay the other parents' own migrations, oldest folder first.
      const [first, ...others] = step.prevIds;
      const rest = historyOf(others, step.folder, historyOf([first!], step.folder));
      for (const other of snapshots) {
        if (rest.has(other.id) && other.deltas) {
          for (const d of other.deltas) state.apply(d, `Migration ${other.folder}`);
        }
      }
    }
    for (const d of step.deltas!) state.apply(d, `Migration ${step.folder}`);
  }
  return { id: head.id, rows: state.list() };
};

// ---------------------------------------------------------------------------
// Comparing with a declaration
// ---------------------------------------------------------------------------

/** How a declaration and drizzle-kit's state compare. */
export type Comparison = MigrationFiles.Comparison;

const pg = Dialect.postgres;

const typeAliases: Record<string, string> = {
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
  varchar: "character varying",
  char: "character",
};

/** A SQL type, spelled one way: `varchar(8)` and `character varying(8)` are the same. */
export const normalizeType = (type: string): string => {
  const t = type.trim().replace(/"/g, "").replace(/\s+/g, " ").toLowerCase();
  const array = /(\[\])+$/.exec(t)?.[0] ?? "";
  const base = t.slice(0, t.length - array.length).replace(/\s*\(\s*/g, "(");
  const m = /^([a-z0-9_ ]+?)(\(.*\))?$/.exec(base);
  if (!m) return t;
  return `${typeAliases[m[1]!] ?? m[1]}${(m[2] ?? "").replace(/\s+/g, "")}${array}`;
};

/** A default expression, spelled one way: `TRUE` and `true`, `'a'::text` and `'a'`. */
export const normalizeDefault = (sql: string): string => {
  let s = sql.trim();
  while (s.startsWith("(") && s.endsWith(")") && balanced(s.slice(1, -1)))
    s = s.slice(1, -1).trim();
  s = s.replace(/::[a-z_][a-z0-9_ ]*(\(\d+(,\s*\d+)?\))?(\[\])*$/i, "");
  if (/^(true|false|null)$/i.test(s)) return s.toLowerCase();
  if (/^-?\d+(\.\d+)?$/.test(s)) return String(Number(s));
  if (/^'-?\d+(\.\d+)?'$/.test(s)) return String(Number(s.slice(1, -1)));
  if (/^'[[{]/.test(s) && s.endsWith("'")) {
    // A JSON literal: jsonb respaces it, so compare it parsed.
    try {
      return `'${JSON.stringify(JSON.parse(s.slice(1, -1).replace(/''/g, "'"))).replace(/'/g, "''")}'`;
    } catch {
      return s;
    }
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
const loose = (sql: string) => sql.replace(/[\s"()]/g, "").toLowerCase();

interface Facts {
  readonly tables: Map<string, Map<string, string>>;
  readonly constraints: Map<string, string>;
  readonly indexes: Map<string, string>;
  readonly enums: Map<string, string>;
  readonly views: Set<string>;
  readonly extensions: Map<string, string>;
  /** Names of CHECK constraints, whose expressions are not compared. */
  readonly checks: Set<string>;
}

const emptyFacts = (): Facts => ({
  tables: new Map(),
  constraints: new Map(),
  indexes: new Map(),
  enums: new Map(),
  views: new Set(),
  extensions: new Map(),
  checks: new Set(),
});

/** A foreign key's target and actions, with `NO ACTION` (the default) left out. */
const foreignKeyFact = (
  table: string,
  columns: ReadonlyArray<string>,
  onDelete: string | undefined,
  onUpdate: string | undefined,
) => {
  const action = (on: string, a: string | undefined) =>
    a === undefined || a.toLowerCase() === "no action" ? "" : ` on ${on} ${a.toLowerCase()}`;
  return `${table}${cols(columns)}${action("delete", onDelete)}${action("update", onUpdate)}`;
};

const columnFact = (type: string, notNull: boolean, def: string | undefined, identity: boolean) =>
  `${normalizeType(type)}${notNull ? " not null" : ""}${def === undefined ? "" : ` default ${normalizeDefault(def)}`}${identity ? " identity" : ""}`;

const cols = (names: ReadonlyArray<unknown>) => `(${names.join(", ")})`;

const declaredFacts = (snapshot: Snapshot.Snapshot, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  for (const o of snapshot.objects) {
    switch (o.kind) {
      case "table": {
        const columns = new Map<string, string>();
        const t = o as Snapshot.TableSnapshot;
        const pk: Array<string> = [];
        for (const c of t.definition.columns) {
          const def = c.default ? pg.literal(c.default.value) : c.defaultSql;
          columns.set(c.name, columnFact(c.type, c.notNull || c.primaryKey, def, c.autoIncrement));
          if (c.primaryKey) pk.push(c.name);
          if (c.unique) f.constraints.set(`unique ${o.name}${cols([c.name])}`, "");
          if (c.references) {
            f.constraints.set(
              `foreign key ${o.name}${cols([c.name])}`,
              foreignKeyFact(
                c.references.table,
                [c.references.column],
                c.references.onDelete,
                c.references.onUpdate,
              ),
            );
          }
        }
        if (pk.length > 0) f.constraints.set(`primary key ${o.name}`, cols(pk));
        for (const k of t.definition.constraints ?? []) {
          switch (k.type) {
            case "primaryKey":
              f.constraints.set(`primary key ${o.name}`, cols(k.columns));
              break;
            case "unique":
              f.constraints.set(
                `unique ${o.name}${cols(k.columns)}`,
                k.nullsNotDistinct ? "nulls not distinct" : "",
              );
              break;
            case "foreignKey":
              f.constraints.set(
                `foreign key ${o.name}${cols(k.columns)}`,
                foreignKeyFact(k.references.table, k.references.columns, k.onDelete, k.onUpdate),
              );
              break;
            case "check":
              f.constraints.set(`check ${o.name}.${k.name}`, "");
              f.checks.add(k.name);
              break;
          }
        }
        f.tables.set(o.name, columns);
        break;
      }
      case "index": {
        const d = o.definition as {
          table: string;
          on: Array<string>;
          unique: boolean;
          where?: string;
        };
        f.indexes.set(
          o.name,
          `${d.unique ? "unique " : ""}on ${d.table} ${loose(d.on.join(","))}${d.where ? ` where ${loose(d.where)}` : ""}`,
        );
        break;
      }
      case "enum":
        f.enums.set(o.name, (o.definition as EnumDefinition).values.join(", "));
        break;
      case "view":
        f.views.add(o.name);
        break;
      case "extension": {
        const d = o.definition as { schema?: string; version?: string };
        f.extensions.set(o.name, d.schema ?? "");
        if (d.version !== undefined)
          unchecked.push(`extension ${o.name}: its version is not compared`);
        break;
      }
      default:
        unchecked.push(`${o.kind} ${o.name}: drizzle-kit does not track it, so check it exists`);
    }
  }
  return f;
};

const stateFacts = (state: State, unchecked: Array<string>): Facts => {
  const f = emptyFacts();
  const inPublic = (r: Row) => r.schema === undefined || r.schema === "public";
  const skipped = new Set<string>();
  for (const r of state.rows) {
    if (r.entityType === "tables" && !inPublic(r)) {
      skipped.add(r.name as string);
      unchecked.push(
        `table ${String(r.schema)}.${String(r.name)}: only the public schema is compared`,
      );
    }
  }
  const of = (type: string) => state.rows.filter((r) => r.entityType === type);
  const ownTable = (r: Row) => inPublic(r) && !skipped.has(r.table as string);

  for (const t of of("tables")) {
    if (!inPublic(t)) continue;
    f.tables.set(t.name as string, new Map());
    if (t.isRlsEnabled) unchecked.push(`table ${String(t.name)}: row level security`);
  }
  for (const c of of("columns")) {
    if (!ownTable(c)) continue;
    const where = `column ${String(c.table)}.${String(c.name)}`;
    const enumType = c.typeSchema !== null && c.typeSchema !== undefined;
    if (enumType && c.typeSchema !== "public") {
      unchecked.push(
        `${where}: its type ${String(c.typeSchema)}.${String(c.type)} is in another schema`,
      );
    }
    const type = `${String(c.type)}${"[]".repeat(Number(c.dimensions ?? 0))}`;
    const identity = isRecord(c.identity);
    if (identity && (c.identity as { type?: string }).type === "always") {
      unchecked.push(`${where}: GENERATED ALWAYS AS IDENTITY (declarations use BY DEFAULT)`);
    }
    if (isRecord(c.generated)) unchecked.push(`${where}: generated column`);
    const def = typeof c.default === "string" ? c.default : undefined;
    f.tables
      .get(c.table as string)
      ?.set(c.name as string, columnFact(type, c.notNull === true, def, identity));
  }
  for (const pk of of("pks")) {
    if (ownTable(pk)) {
      f.constraints.set(`primary key ${String(pk.table)}`, cols(pk.columns as Array<string>));
    }
  }
  for (const u of of("uniques")) {
    if (!ownTable(u)) continue;
    f.constraints.set(
      `unique ${String(u.table)}${cols(u.columns as Array<string>)}`,
      u.nullsNotDistinct === true ? "nulls not distinct" : "",
    );
  }
  for (const fk of of("fks")) {
    if (!ownTable(fk)) continue;
    f.constraints.set(
      `foreign key ${String(fk.table)}${cols(fk.columns as Array<string>)}`,
      foreignKeyFact(
        `${fk.schemaTo === "public" ? "" : `${String(fk.schemaTo)}.`}${String(fk.tableTo)}`,
        fk.columnsTo as Array<string>,
        typeof fk.onDelete === "string" ? fk.onDelete : undefined,
        typeof fk.onUpdate === "string" ? fk.onUpdate : undefined,
      ),
    );
  }
  for (const c of of("checks")) {
    if (!ownTable(c)) continue;
    f.constraints.set(`check ${String(c.table)}.${String(c.name)}`, "");
    f.checks.add(c.name as string);
  }
  for (const i of of("indexes")) {
    if (!ownTable(i)) continue;
    const columns = i.columns as Array<{
      value: string;
      isExpression: boolean;
      asc: boolean;
      nullsFirst: boolean;
      opclass: unknown;
    }>;
    const special =
      i.method !== "btree" ||
      (typeof i.with === "string" && i.with !== "") ||
      columns.some((c) => c.opclass || !c.asc || c.nullsFirst || /\s[a-z_]+_ops$/i.test(c.value));
    if (special) {
      unchecked.push(`index ${String(i.name)}: method, operator class, order or storage options`);
      continue;
    }
    const on = columns.map((c) => (c.isExpression ? c.value : pg.quote(c.value))).join(",");
    f.indexes.set(
      i.name as string,
      `${i.isUnique ? "unique " : ""}on ${String(i.table)} ${loose(on)}${typeof i.where === "string" ? ` where ${loose(i.where)}` : ""}`,
    );
  }
  for (const e of of("enums")) {
    if (inPublic(e)) f.enums.set(e.name as string, (e.values as Array<string>).join(", "));
    else
      unchecked.push(
        `enum ${String(e.schema)}.${String(e.name)}: only the public schema is compared`,
      );
  }
  for (const e of of("extensions")) f.extensions.set(e.name as string, e.schema as string);
  for (const v of of("views")) {
    if (!inPublic(v)) {
      unchecked.push(
        `view ${String(v.schema)}.${String(v.name)}: only the public schema is compared`,
      );
      continue;
    }
    f.views.add(v.name as string);
    if (v.materialized) unchecked.push(`view ${String(v.name)}: materialized`);
  }
  for (const type of ["schemas", "sequences", "roles", "policies", "privileges", "procedures"]) {
    for (const r of of(type)) {
      if (type === "schemas" && r.name === "public") continue;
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
      out.push(`${what}${k}: in the database (${a || "as is"}), but not declared`);
  }
};

/**
 * Compare a declaration, as `Snapshot.fromDatabase` renders it for Postgres,
 * with the state drizzle-kit left. Names, types, nullability, defaults, keys,
 * plain indexes and enum values must match; view bodies are compared by name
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
  compareMaps("", d.constraints, s.constraints, differences, (k) =>
    oneSided.has(/^(?:primary key|unique|foreign key|check) ([^(.]+)/.exec(k)?.[1] ?? ""),
  );
  compareMaps("index ", d.indexes, s.indexes, differences, (_, v) =>
    oneSided.has(/^(?:unique )?on (\S+)/.exec(v)?.[1] ?? ""),
  );
  compareMaps("enum ", d.enums, s.enums, differences);
  const views = (from: Set<string>) => new Map([...from].map((v) => [v, ""]));
  compareMaps("view ", views(d.views), views(s.views), differences);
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
  if (checks.length > 0)
    unchecked.push(`checks (${checks.join(", ")}): expressions are not compared`);
  if (d.views.size > 0)
    unchecked.push(`views (${[...d.views].join(", ")}): bodies are not compared`);
  return { differences, unchecked };
};
