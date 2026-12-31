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
import { jsonText, parseJson } from "@thomasfosterau/effect-orm/internal/json";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Equal from "effect/Equal";
import * as HashSet from "effect/HashSet";
import { Dialect, type Snapshot } from "@thomasfosterau/effect-orm";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import type { EnumDefinition } from "./Type.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as String from "effect/String";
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

const isRecord = (input: unknown): input is UnknownFields =>
  Predicate.isObjectOrArray(input) && !globalThis.Array.isArray(input);

/**
 * Whether a parsed `snapshot.json` was written by drizzle-kit, of any
 * version or dialect.
 */
export const isSnapshot = (
  input: unknown,
): input is { readonly id: string; readonly dialect: string } =>
  isRecord(input) && Predicate.isString(input.id) && Predicate.isString(input.dialect);

const parse = ({ folder, snapshot }: SnapshotFile): Parsed => {
  if (!isRecord(snapshot) || snapshot.dialect !== "postgres") {
    return fail(`${folder}/snapshot.json is not a drizzle-kit Postgres snapshot`);
  }
  // SAFETY: drizzle-kit writes `prevIds` as an array of snapshot ids.
  const prevIds = globalThis.Array.isArray(snapshot.prevIds)
    ? (snapshot.prevIds as globalThis.Array<string>)
    : [];
  const id = globalThis.String(snapshot.id);
  if (globalThis.Array.isArray(snapshot.deltas)) {
    // SAFETY: a format 9 `diff` snapshot's `deltas` are drizzle-kit's entity changes.
    return { folder, id, prevIds, deltas: snapshot.deltas as globalThis.Array<Delta> };
  }
  if (globalThis.Array.isArray(snapshot.ddl)) {
    // SAFETY: a format 9 `base` snapshot's `ddl` holds one row per entity.
    return { folder, id, prevIds, ddl: snapshot.ddl as globalThis.Array<Row> };
  }
  return fail(
    `${folder}/snapshot.json is in drizzle-kit's format ${globalThis.String(snapshot.version)}, from before drizzle-kit 1.0. Run drizzle-kit up to upgrade the folder first.`,
  );
};

// drizzle-kit's identity of each entity type (`createDDL` in drizzle-kit).
const identity = HashMap.fromIterable<string, (r: Row) => ReadonlyArray<unknown>>(
  Record.toEntries({
    schemas: (row: Row) => [row.name],
    roles: (row: Row) => [row.name],
    tables: (row: Row) => [row.schema, row.name],
    enums: (row: Row) => [row.schema, row.name],
    sequences: (row: Row) => [row.schema, row.name],
    views: (row: Row) => [row.schema, row.name],
    procedures: (row: Row) => [row.schema, row.name],
    indexes: (row: Row) => [row.schema, row.name],
    privileges: (row: Row) => [row.schema, row.table, row.grantor, row.grantee, row.type],
  }),
);

/** drizzle-kit's key for a row: its entity type and identity, as in a delta's `key`. */
export const keyOf = (row: Row): string =>
  `${row.entityType}\0${jsonText(Option.getOrElse(HashMap.get(identity, row.entityType), () => (result: Row) => [result.schema, result.table, result.name])(row))}`;

class Entities {
  private readonly rows = MutableHashMap.empty<string, Row>();
  constructor(rows: ReadonlyArray<Row> = []) {
    Array.forEach(rows, (row) => this.create(row, "base"));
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
  get = (key: string): Option.Option<Row> => MutableHashMap.get(this.rows, key);
  list = (): ReadonlyArray<Row> => [...MutableHashMap.values(this.rows)];
}

/** The deltas that turn `from` into `to`, for a migration whose snapshot holds every entity. */
const diffRows = (from: ReadonlyArray<Row>, to: ReadonlyArray<Row>): ReadonlyArray<Delta> => {
  const byKey = (rows: ReadonlyArray<Row>) =>
    HashMap.fromIterable(rows.map((row) => [keyOf(row), row] as const));
  const before = byKey(from);
  const after = byKey(to);
  return [
    ...[...HashMap.keys(before)]
      .filter((key) => !HashMap.has(after, key))
      .map((key): Delta => ({ op: "drop", key })),
    ...[...after].flatMap(([key, row]): ReadonlyArray<Delta> =>
      Option.match(HashMap.get(before, key), {
        onNone: () => [{ op: "create", row }],
        onSome: (old) => (Equal.equals(old, row) ? [] : [{ op: "alter", key, set: row }]),
      }),
    ),
  ];
};

/** `columns public.users.email`, from an entity's key. */
const describeKey = (key: string) => {
  const [type, id] = key.split("\0");
  // SAFETY: `keyOf` and drizzle-kit write the identity as a JSON array of names.
  const names = parseJson(id ?? "[]") as ReadonlyArray<unknown>;
  return `${type} ${names.filter(Predicate.isString).join(".")}`;
};

/** One change to an entity: its keys before and after, and the tables it belongs to. */
interface Change {
  /** How a message names it: `columns public.users.email`. */
  readonly name: string;
  readonly keys: ReadonlyArray<string>;
  readonly tables: ReadonlyArray<string>;
  /** Whether it drops or renames something, which can take what depends on it along. */
  readonly removes: boolean;
}

/** The tables a row is, is on, or (a foreign key) points to. */
const tablesOf = (row: Row): ReadonlyArray<string> =>
  row.entityType === "tables"
    ? [jsonText([row.schema, row.name])]
    : [
        ...(Predicate.isString(row.table) ? [jsonText([row.schema, row.table])] : []),
        ...(Predicate.isString(row.tableTo)
          ? [jsonText([row.schemaTo ?? row.schema, row.tableTo])]
          : []),
      ];

/** What each delta changes, given the entities before the migration. */
const changesOf = (before: Entities, deltas: ReadonlyArray<Delta>): ReadonlyArray<Change> =>
  deltas.map((delta) => {
    if (delta.op === "create")
      return {
        name: describeKey(keyOf(delta.row)),
        keys: [keyOf(delta.row)],
        tables: tablesOf(delta.row),
        removes: false,
      };
    const old = Option.toArray(before.get(delta.key));
    // SAFETY: a delta's `set` holds columns of the row's own entity type.
    const next = delta.op === "drop" ? [] : old.map((row) => ({ ...row, ...delta.set }));
    return {
      name: describeKey(delta.key),
      keys: Array.dedupe([delta.key, ...next.map(keyOf)]),
      tables: Array.dedupe([...old, ...next].flatMap(tablesOf)),
      removes: delta.op !== "alter",
    };
  });

/**
 * What two unmerged branches can't both have changed: one entity, or entities
 * of one table when either branch drops or renames one of them.
 */
const conflicts = (
  left: ReadonlyArray<Change>,
  right: ReadonlyArray<Change>,
): ReadonlyArray<string> =>
  left.flatMap((change) =>
    right.flatMap((other) => {
      const same = Array.intersection(change.keys, other.keys);
      if (Array.isReadonlyArrayNonEmpty(same)) return same.map(describeKey);
      return (change.removes || other.removes) &&
        Array.isReadonlyArrayNonEmpty(Array.intersection(change.tables, other.tables))
        ? [`${change.name} and ${other.name}`]
        : [];
    }),
  );

/**
 * The state after the newest migration in a drizzle-kit migrations folder.
 *
 * Two branches that each added a migration leave two heads. drizzle-kit
 * applies such a folder in name order, and so does this, when the branches
 * changed different things. Fails with {@link DrizzleKitError} when they
 * changed the same thing, or the history is broken: a missing parent, or two
 * migrations that collide.
 */
export const reconstruct = (files: ReadonlyArray<SnapshotFile>): State => {
  const sorted = Array.sort(
    files,
    Order.mapInput(Order.String, (snapshotFile: (typeof files)[number]) => snapshotFile.folder),
  );
  const custom: globalThis.Array<CustomMigration> = [];
  const kept: globalThis.Array<SnapshotFile> = [];
  Array.forEach(sorted, (file) => {
    const previous = Array.last(kept);
    const sql = customSql(file, previous);
    if (Option.isSome(sql)) {
      custom.push({ folder: file.folder, touches: touchedBy(sql.value) });
      // A verbatim copy, id included, would read as a second head: it adds
      // nothing to replay.
      if (Option.exists(previous, (snapshotFile) => sameJson(file.snapshot, snapshotFile.snapshot)))
        return;
    }
    kept.push(file);
  });
  const snapshots = kept.map(parse);
  if (Array.isReadonlyArrayEmpty(snapshots))
    return fail("There are no drizzle-kit snapshots to read");
  const byId = MutableHashMap.fromIterable(
    snapshots.map((snapshot) => [snapshot.id, snapshot] as const),
  );
  const lookup = (id: string, from: string) =>
    Option.getOrElse(MutableHashMap.get(byId, id), () =>
      fail(`The parent ${id} of migration ${from} is missing; restore its folder from git`),
    );
  Array.forEach(snapshots, (snapshot) =>
    Array.forEach(snapshot.prevIds, (id) => {
      if (id !== originId) lookup(id, snapshot.folder);
    }),
  );
  const parents = HashSet.fromIterable(snapshots.flatMap((snapshot) => snapshot.prevIds));
  const heads = snapshots.filter((snapshot) => !HashSet.has(parents, snapshot.id));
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
      Array.forEach(lookup(id, from).prevIds, visit);
    };
    Array.forEach(ids, visit);
    return found;
  };

  /** The entities after `target`, or, with `without`, after everything it builds on. */
  const entitiesAt = (target: Parsed, without = false): Entities => {
    // The diff snapshots from the target back to the base snapshot they descend from.
    const chain: globalThis.Array<readonly [Parsed, ReadonlyArray<Delta>]> = [];
    const baseOf = (parsed: Parsed): Parsed => {
      if (!parsed.deltas) return parsed;
      chain.push([parsed, parsed.deltas]);
      const first = parsed.prevIds[0];
      if (first === undefined || first === originId)
        return fail(`Migration ${parsed.folder} does not descend from a base snapshot`);
      return baseOf(lookup(first, parsed.folder));
    };
    const state = new Entities(baseOf(target).ddl);
    Array.forEach(Array.reverse(chain), ([step, deltas]) => {
      if (step.prevIds.length > 1) {
        // A merge: replay the other parents' own migrations, oldest folder first.
        const rest = historyOf(
          step.prevIds.slice(1),
          step.folder,
          historyOf(step.prevIds.slice(0, 1), step.folder),
        );
        Array.forEach(snapshots, (other) => {
          if (MutableHashSet.has(rest, other.id) && other.deltas)
            replay(state, other, other.deltas);
        });
      }
      if (!(without && step === target)) replay(state, step, deltas);
    });
    return state;
  };
  const replay = (state: Entities, snapshot: Parsed, deltas: ReadonlyArray<Delta>) =>
    Array.forEach(deltas, (delta) => state.apply(delta, `Migration ${snapshot.folder}`));
  /** A migration's own changes, whether its snapshot is a diff or holds every entity. */
  const own = (parsed: Parsed) => {
    if (parsed.deltas) return { before: entitiesAt(parsed, true), deltas: parsed.deltas };
    const [parent] = parsed.prevIds;
    const before =
      parent === undefined || parent === originId
        ? new Entities()
        : entitiesAt(lookup(parent, parsed.folder));
    return { before, deltas: diffRows(before.list(), parsed.ddl ?? []) };
  };
  /** The migrations of `head` that `others` don't have, oldest folder first. */
  const only = (head: Parsed, ...others: ReadonlyArray<Parsed>) => {
    const theirs = historyOf(
      others.map((other) => other.id),
      head.folder,
    );
    const mine = historyOf([head.id], head.folder, theirs);
    return snapshots.filter((snapshot) => MutableHashSet.has(mine, snapshot.id));
  };
  const branchChanges = (head: Parsed, other: Parsed) =>
    only(head, other).flatMap((parsed) => {
      const { before, deltas } = own(parsed);
      return changesOf(before, deltas);
    });
  const clashes = Array.dedupe(
    heads.flatMap((head, index) =>
      heads
        .slice(index + 1)
        .flatMap((other) => conflicts(branchChanges(head, other), branchChanges(other, head))),
    ),
  );
  if (Array.isReadonlyArrayNonEmpty(clashes)) {
    return fail(
      `The drizzle-kit history has ${heads.length} heads (${heads.map((h) => h.folder).join(", ")}) that change the same things: ${clashes.join("; ")}. Generate a migration with drizzle-kit to merge them first`,
    );
  }
  // Snapshots are in folder order, so the last head is the newest migration.
  const head = Array.getUnsafe(heads, heads.length - 1);
  const state = entitiesAt(head);
  const merged: globalThis.Array<Parsed> = [head];
  Array.forEach(heads.slice(0, -1), (other) => {
    Array.forEach(only(other, ...merged), (parsed) => replay(state, parsed, own(parsed).deltas));
    merged.push(other);
  });
  return {
    id: head.id,
    rows: state.list(),
    ...definedKeys({ custom: Array.isReadonlyArrayNonEmpty(custom) ? custom : undefined }),
  };
};

const sameJson = (left: unknown, right: unknown) => Equal.equals(left, right);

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
  const snapshot = file.snapshot;
  const custom =
    isRecord(snapshot) && globalThis.Array.isArray(snapshot.deltas)
      ? Array.isReadonlyArrayEmpty(snapshot.deltas)
      : Option.exists(previous, (snapshotFile) =>
          sameJson(contentOf(snapshot), contentOf(snapshotFile.snapshot)),
        );
  return custom ? Option.some(sql) : Option.none();
};

const identifier = globalThis.String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const qualifiedName = globalThis.String.raw`${identifier}(?:\s*\.\s*${identifier})?`;

/** An identifier as Postgres folds it: unquoted ones are lower-cased. */
const unquote = (id: string) =>
  id.startsWith('"') ? id.slice(1, -1).replace(/""/g, '"') : id.toLowerCase();

/** `[schema, name]` of a possibly qualified name. */
const splitName = (name: string): readonly [schema: string, name: string] => {
  const parts = (name.match(new RegExp(identifier, "g")) ?? []).map(unquote);
  return parts.length > 1
    ? [Array.getUnsafe(parts, 0), Array.getUnsafe(parts, 1)]
    : ["", Array.getUnsafe(parts, 0)];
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
  const target = {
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
    .map((part) => part.replace(/\s+/g, " ").trim());
  const rules: ReadonlyArray<readonly [string, (m: RegExpExecArray) => void]> = [
    [
      globalThis.String
        .raw`CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(${identifier}) ON (?:ONLY )?(${qualifiedName})`,
      (match) =>
        MutableHashSet.add(
          target.indexes,
          qualified(splitName(Array.getUnsafe(match, 2))[0], unquote(Array.getUnsafe(match, 1))),
        ),
    ],
    [
      globalThis.String
        .raw`CREATE (?:(?:UNLOGGED|TEMP|TEMPORARY) )?TABLE (?:IF NOT EXISTS )?(${qualifiedName})`,
      (match) => MutableHashSet.add(target.tables, nameOf(Array.getUnsafe(match, 1))),
    ],
    [
      globalThis.String
        .raw`CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW (?:IF NOT EXISTS )?(${qualifiedName})`,
      (match) => MutableHashSet.add(target.views, nameOf(Array.getUnsafe(match, 1))),
    ],
    [
      globalThis.String.raw`(?:CREATE|ALTER) TYPE (${qualifiedName})`,
      (match) => MutableHashSet.add(target.enums, nameOf(Array.getUnsafe(match, 1))),
    ],
    [
      globalThis.String.raw`CREATE SCHEMA (?:IF NOT EXISTS )?(${identifier})`,
      (match) => MutableHashSet.add(target.schemas, unquote(Array.getUnsafe(match, 1))),
    ],
    [
      globalThis.String.raw`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${qualifiedName}) (.*)$`,
      (match) => {
        const table = nameOf(Array.getUnsafe(match, 1));
        const actions = Array.getUnsafe(match, 2);
        if (/\bADD (?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i.test(actions)) {
          MutableHashSet.add(target.constraintTables, table);
        }
        const columns = new RegExp(
          globalThis.String
            .raw`\b(?:ADD (?:COLUMN )?(?:IF NOT EXISTS )?|ALTER (?:COLUMN )?)(${identifier})`,
          "gi",
        );
        Array.forEach([...actions.matchAll(columns)], (current) => {
          const column = unquote(Array.getUnsafe(current, 1));
          if (!HashSet.has(notColumns, column))
            MutableHashSet.add(target.columns, `${table}.${column}`);
        });
      },
    ],
  ];
  Array.forEach(statements, (statement) =>
    Option.map(
      Array.findFirst(rules, ([pattern, apply]) =>
        Option.map(
          Option.fromNullishOr(re(pattern).exec(statement)),
          (match) => () => apply(match),
        ),
      ),
      (run) => run(),
    ),
  );
  return Record.map(target, (names) => HashSet.fromIterable(names));
};

// ---------------------------------------------------------------------------
// Comparing with a declaration
// ---------------------------------------------------------------------------

/** How a declaration and drizzle-kit's state compare. */
export type Comparison = MigrationFiles.Comparison;

const pg = Dialect.postgres;

const typeAliases = HashMap.fromIterable<string, string>(
  Record.toEntries({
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
  const lowerCase = type.trim().replace(/"/g, "").replace(/\s+/g, " ").toLowerCase();
  const array = /(\[\])+$/.exec(lowerCase)?.[0] ?? "";
  const base = lowerCase.slice(0, lowerCase.length - array.length).replace(/\s*\(\s*/g, "(");
  const match = /^([a-z0-9_ ]+?)(\(.*\))?$/.exec(base);
  if (!match) return lowerCase;
  return `${Option.getOrElse(HashMap.get(typeAliases, Array.getUnsafe(match, 1)), () => Array.getUnsafe(match, 1))}${(match[2] ?? "").replace(/\s+/g, "")}${array}`;
};

const unwrapped = (text: string): string =>
  text.startsWith("(") && text.endsWith(")") && balanced(text.slice(1, -1))
    ? unwrapped(text.slice(1, -1).trim())
    : text;

/** A default expression, spelled one way: `TRUE` and `true`, `'a'::text` and `'a'`. */
export const normalizeDefault = (sql: string): string => {
  let unwrappedText = unwrapped(sql.trim());
  unwrappedText = unwrappedText.replace(
    /::(?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_ ]*"?(\(\d+(,\s*\d+)?\))?(\[\])*$/i,
    "",
  );
  if (/^(true|false|null)$/i.test(unwrappedText)) return unwrappedText.toLowerCase();
  if (/^-?\d+(\.\d+)?$/.test(unwrappedText)) return globalThis.String(Number(unwrappedText));
  if (/^'-?\d+(\.\d+)?'$/.test(unwrappedText))
    return globalThis.String(Number(unwrappedText.slice(1, -1)));
  if (/^'[[{]/.test(unwrappedText) && unwrappedText.endsWith("'")) {
    // A JSON literal: jsonb respaces it, so compare it parsed.
    return Option.match(
      Schema.decodeOption(JsonText)(unwrappedText.slice(1, -1).replace(/''/g, "'")),
      {
        onNone: () => unwrappedText,
        onSome: (json) => `'${Schema.encodeSync(JsonText)(json).replace(/'/g, "''")}'`,
      },
    );
  }
  return unwrappedText.startsWith("'") ? unwrappedText : unwrappedText.toLowerCase();
};

const balanced = (text: string) => {
  const end = Array.reduce(String.split(text, ""), 0, (depth, part) =>
    depth < 0 ? depth : depth + (part === "(" ? 1 : part === ")" ? -1 : 0),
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
  !Predicate.isString(schema) || schema === "" || schema === "public"
    ? globalThis.String(name)
    : `${schema}.${globalThis.String(name)}`;

const setConstraint = (facts: Facts, table: string, key: string, value: string) => {
  MutableHashMap.set(facts.constraints, key, value);
  MutableHashMap.set(facts.constraintTables, key, table);
};

const fkAction = (on: string, option: Option.Option<string>) =>
  Option.match(
    Option.filter(option, (text) => text.toLowerCase() !== "no action"),
    { onNone: () => "", onSome: (text) => ` on ${on} ${text.toLowerCase()}` },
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
  `${normalizeType(type)}${notNull ? " not null" : ""}${Option.match(def, { onNone: () => "", onSome: (digits) => ` default ${normalizeDefault(digits)}` })}${identityKind === "always" ? " identity always" : identityKind ? " identity" : ""}${generated ? ` generated ${generated}` : ""}`;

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
  `${loose(expr)}${Option.match(Option.filter(opclass, String.isNonEmpty), { onNone: () => "", onSome: (output) => ` ${output.toLowerCase()}` })}${desc ? " desc" : ""}${nullsFirst === desc ? "" : nullsFirst ? " nulls first" : " nulls last"}`;

/** Parse a declared key: `"col"`, `(expr)`, then an operator class, ASC/DESC and NULLS. */
const declaredIndexKey = (sql: string): string => {
  let rest = sql.trim();
  const firstNullishOr = Option.fromNullishOr(/\s+NULLS\s+(FIRST|LAST)$/i.exec(rest));
  const nulls = Option.map(
    firstNullishOr,
    (value) => Array.getUnsafe(value, 1).toUpperCase() === "FIRST",
  );
  if (Option.isSome(firstNullishOr)) rest = rest.slice(0, firstNullishOr.value.index);
  let desc = false;
  const match = /\s+(ASC|DESC)$/i.exec(rest);
  if (match) {
    desc = Array.getUnsafe(match, 1).toUpperCase() === "DESC";
    rest = rest.slice(0, match.index);
  }
  const secondNullishOr = Option.fromNullishOr(
    /^(\(.*\)|"[^"]*"|[a-z_][a-z0-9_]*)\s+([a-z_][a-z0-9_.]*)$/is.exec(rest),
  );
  const opclass = Option.map(secondNullishOr, (value) => Array.getUnsafe(value, 2));
  if (Option.isSome(secondNullishOr)) rest = Array.getUnsafe(secondNullishOr.value, 1);
  return indexKey(
    rest,
    opclass,
    desc,
    Option.getOrElse(nulls, () => desc),
  );
};

const withFact = (writer: Readonly<globalThis.Record<string, string | number | boolean>> = {}) =>
  Array.sort(
    Record.toEntries(writer).map(([key, value]) => `${key}=${globalThis.String(value)}`),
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
  `${unique ? "unique " : ""}on ${table}${method === "btree" ? "" : ` using ${method}`} ${keys.join(",")}${Option.match(Option.filter(where, String.isNonEmpty), { onNone: () => "", onSome: (word) => ` where ${loose(word)}` })}${storage ? ` with ${storage}` : ""}`;

/** Records one declared object's facts, in the facts a `snapshot.json` state yields. */
type Declare = (
  f: Facts,
  o: Snapshot.ObjectSnapshot,
  name: string,
  unchecked: globalThis.Array<string>,
) => void;

/** A declared column's fact, as `columnFact` writes the state's. */
const declaredColumnFact = (
  columnSnapshot: Snapshot.TableSnapshot["definition"]["columns"][number],
): string =>
  columnFact(
    columnSnapshot.type,
    columnSnapshot.notNull || columnSnapshot.primaryKey,
    columnSnapshot.generated
      ? Option.none()
      : columnSnapshot.default
        ? Option.some(pg.literal(columnSnapshot.default.value))
        : Option.fromUndefinedOr(columnSnapshot.defaultSql),
    columnSnapshot.identity
      ? columnSnapshot.identity.always
        ? "always"
        : "byDefault"
      : columnSnapshot.autoIncrement && "byDefault",
    columnSnapshot.generated?.mode,
  );

/** A table's columns' facts, and the keys and references declared on them. */
const declareColumns = (
  facts: Facts,
  tableSnapshot: Snapshot.TableSnapshot,
  name: string,
  columns: ByName,
): void => {
  const pk: globalThis.Array<string> = [];
  Array.forEach(tableSnapshot.definition.columns, (column) => {
    if (column.generated) MutableHashSet.add(facts.generated, `${name}.${column.name}`);
    MutableHashMap.set(columns, column.name, declaredColumnFact(column));
    if (column.primaryKey) pk.push(column.name);
    if (column.unique) setConstraint(facts, name, `unique ${name}${cols([column.name])}`, "");
    if (column.references) {
      setConstraint(
        facts,
        name,
        `foreign key ${name}${cols([column.name])}`,
        foreignKeyFact(
          qualified(column.references.namespace, column.references.table),
          [column.references.column],
          Option.fromUndefinedOr(column.references.onDelete),
          Option.fromUndefinedOr(column.references.onUpdate),
        ),
      );
    }
  });
  if (Array.isReadonlyArrayNonEmpty(pk))
    setConstraint(facts, name, `primary key ${name}`, cols(pk));
};

/** The facts of a table's own constraints. */
const declareConstraints = (
  facts: Facts,
  tableSnapshot: Snapshot.TableSnapshot,
  name: string,
  unchecked: globalThis.Array<string>,
): void => {
  Array.forEach(tableSnapshot.definition.constraints ?? [], (constraintSnapshot) => {
    Match.value(constraintSnapshot).pipe(
      Match.discriminatorsExhaustive("type")({
        primaryKey: (primaryKey) =>
          setConstraint(facts, name, `primary key ${name}`, cols(primaryKey.columns)),
        unique: (unique) =>
          setConstraint(
            facts,
            name,
            `unique ${name}${cols(unique.columns)}`,
            unique.nullsNotDistinct ? "nulls not distinct" : "",
          ),
        foreignKey: (foreignKey) =>
          setConstraint(
            facts,
            name,
            `foreign key ${name}${cols(foreignKey.columns)}`,
            foreignKeyFact(
              qualified(foreignKey.references.namespace, foreignKey.references.table),
              foreignKey.references.columns,
              Option.fromUndefinedOr(foreignKey.onDelete),
              Option.fromUndefinedOr(foreignKey.onUpdate),
            ),
          ),
        check: (check) => {
          setConstraint(facts, name, `check ${check.name} on ${name}`, "");
          MutableHashSet.add(facts.checks, check.name);
        },
        exclude: (exclude) => {
          unchecked.push(
            `exclusion constraint ${exclude.name} on ${name}: drizzle-kit does not track it`,
          );
        },
      }),
    );
  });
};

const declareTable: Declare = (facts, objectSnapshot, name, unchecked) => {
  const columns: ByName = MutableHashMap.empty();
  // SAFETY: `declareTable` is only called for objects of kind `table`.
  const tableSnapshot = objectSnapshot as Snapshot.TableSnapshot;
  declareColumns(facts, tableSnapshot, name, columns);
  declareConstraints(facts, tableSnapshot, name, unchecked);
  MutableHashMap.set(facts.tables, name, columns);
};

const declareIndex: Declare = (facts, objectSnapshot) => {
  // SAFETY: `declareIndex` is only called for objects of kind `index`, whose definition is an
  // `IndexDefinition`.
  const definition = objectSnapshot.definition as {
    table: string;
    namespace?: string;
    on: globalThis.Array<string>;
    unique: boolean;
    where?: string;
    using?: string;
    with?: globalThis.Record<string, string | number | boolean>;
  };
  MutableHashMap.set(
    facts.indexes,
    qualified(definition.namespace, objectSnapshot.name),
    indexFact(
      definition.unique,
      qualified(definition.namespace, definition.table),
      definition.using ?? "btree",
      definition.on.map(declaredIndexKey),
      Option.fromUndefinedOr(definition.where),
      withFact(definition.with),
    ),
  );
};

const declareExtension: Declare = (facts, objectSnapshot, _name, unchecked) => {
  // SAFETY: `declareExtension` is only called for objects of kind `extension`.
  const definition = objectSnapshot.definition as { schema?: string; version?: string };
  MutableHashMap.set(facts.extensions, objectSnapshot.name, definition.schema ?? "");
  if (definition.version !== undefined)
    unchecked.push(`extension ${objectSnapshot.name}: its version is not compared`);
};

const declareOther: Declare = (facts, objectSnapshot, name, unchecked) => {
  if (objectSnapshot.kind === "raw") MutableHashSet.add(facts.raw, objectSnapshot.name);
  unchecked.push(
    `${objectSnapshot.kind} ${name}: drizzle-kit does not track it, so check it exists`,
  );
};

const declaredFacts = (snapshot: Snapshot.Snapshot, unchecked: globalThis.Array<string>): Facts => {
  const emptyFactsResult = emptyFacts();
  Array.forEach(snapshot.objects, (objectSnapshot) => {
    const name = qualified(objectSnapshot.namespace, objectSnapshot.name);
    // The migrator creates a schema for whatever is in it, declared or not.
    if (objectSnapshot.namespace !== undefined && objectSnapshot.namespace !== "public")
      MutableHashSet.add(emptyFactsResult.schemas, objectSnapshot.namespace);
    const declare = Match.value(objectSnapshot.kind).pipe(
      Match.when("table", (): Declare => declareTable),
      Match.when("index", () => declareIndex),
      Match.when(
        "enum",
        (): Declare => (facts) =>
          // SAFETY: an `enum` object's definition is an `EnumDefinition`.
          MutableHashMap.set(
            facts.enums,
            name,
            (objectSnapshot.definition as EnumDefinition).values.join(", "),
          ),
      ),
      Match.when("view", (): Declare => (facts) => MutableHashMap.set(facts.views, name, "")),
      Match.when(
        "materializedView",
        (): Declare => (facts) => MutableHashMap.set(facts.views, name, "materialized"),
      ),
      Match.when(
        "schema",
        (): Declare => (facts) => MutableHashSet.add(facts.schemas, objectSnapshot.name),
      ),
      Match.when("extension", () => declareExtension),
      Match.orElse(() => declareOther),
    );
    declare(emptyFactsResult, objectSnapshot, name, unchecked);
  });
  return emptyFactsResult;
};

const tableOf = (row: Row) => qualified(row.schema, row.table);

const stateFacts = (state: State, unchecked: globalThis.Array<string>): Facts => {
  const facts = emptyFacts();
  const of = (type: string) => state.rows.filter((row) => row.entityType === type);

  Array.forEach(of("tables"), (row) => {
    const name = qualified(row.schema, row.name);
    MutableHashMap.set(facts.tables, name, MutableHashMap.empty());
    if (row.isRlsEnabled) unchecked.push(`table ${name}: row level security`);
  });
  Array.forEach(of("columns"), (row) => {
    const table = tableOf(row);
    const type = `${row.typeSchema === null || row.typeSchema === undefined ? "" : qualified(row.typeSchema, "")}${globalThis.String(row.type)}${"[]".repeat(Number(row.dimensions ?? 0))}`;
    // SAFETY: drizzle-kit writes a column's `identity` as `{ type: "always" | "byDefault", ... }`.
    const identityKind = !isRecord(row.identity)
      ? false
      : (row.identity as { type?: string }).type === "always"
        ? "always"
        : "byDefault";
    // SAFETY: drizzle-kit writes a column's `generated` as `{ type: "stored" | "virtual", as }`.
    const generated = isRecord(row.generated) ? (row.generated as { type?: string }) : undefined;
    if (generated) MutableHashSet.add(facts.generated, `${table}.${globalThis.String(row.name)}`);
    const def = Option.liftPredicate(
      row.default,
      (data): data is string => Predicate.isString(data) && !generated,
    );
    Option.map(MutableHashMap.get(facts.tables, table), (columns) =>
      MutableHashMap.set(
        columns,
        globalThis.String(row.name),
        columnFact(type, row.notNull === true, def, identityKind, generated?.type ?? undefined),
      ),
    );
  });
  Array.forEach(of("pks"), (pk) => {
    const table = tableOf(pk);
    // SAFETY: drizzle-kit writes a primary key's `columns` as an array of column names.
    setConstraint(
      facts,
      table,
      `primary key ${table}`,
      cols(pk.columns as globalThis.Array<string>),
    );
  });
  Array.forEach(of("uniques"), (row) => {
    const table = tableOf(row);
    setConstraint(
      facts,
      table,
      // SAFETY: drizzle-kit writes a unique constraint's `columns` as an array of column names.
      `unique ${table}${cols(row.columns as globalThis.Array<string>)}`,
      row.nullsNotDistinct === true ? "nulls not distinct" : "",
    );
  });
  Array.forEach(of("fks"), (fk) => {
    const table = tableOf(fk);
    setConstraint(
      facts,
      table,
      // SAFETY: drizzle-kit writes a foreign key's `columns` as an array of column names.
      `foreign key ${table}${cols(fk.columns as globalThis.Array<string>)}`,
      foreignKeyFact(
        qualified(fk.schemaTo, fk.tableTo),
        // SAFETY: drizzle-kit writes a foreign key's `columnsTo` as an array of column names.
        fk.columnsTo as globalThis.Array<string>,
        Option.liftPredicate(fk.onDelete, Predicate.isString),
        Option.liftPredicate(fk.onUpdate, Predicate.isString),
      ),
    );
  });
  Array.forEach(of("checks"), (row) => {
    const table = tableOf(row);
    setConstraint(facts, table, `check ${globalThis.String(row.name)} on ${table}`, "");
    MutableHashSet.add(facts.checks, globalThis.String(row.name));
  });
  Array.forEach(of("indexes"), (row) => {
    // SAFETY: drizzle-kit writes an index's `columns` in this shape.
    const columns = row.columns as globalThis.Array<{
      value: string;
      isExpression: boolean;
      asc: boolean;
      nullsFirst: boolean;
      opclass: SqlNullable<{ name?: string; default?: boolean }>;
    }>;
    const keys = columns.map((column) => {
      // drizzle-kit keeps an operator class written into sql`...` in the expression.
      const inline = column.isExpression
        ? /^(.*\S)\s+([a-z_][a-z0-9_]*_ops)$/is.exec(column.value)
        : null;
      return indexKey(
        inline
          ? Array.getUnsafe(inline, 1)
          : column.isExpression
            ? `(${column.value})`
            : column.value,
        column.opclass && !column.opclass.default
          ? Option.fromUndefinedOr(column.opclass.name)
          : Option.map(Option.fromNullishOr(inline), (match) => Array.getUnsafe(match, 2)),
        !column.asc,
        column.nullsFirst,
      );
    });
    const name = qualified(row.schema, row.name);
    if (
      columns.some((column) => column.opclass && !column.opclass.default && !column.opclass.name)
    ) {
      unchecked.push(`index ${name}: operator classes`);
    }
    const storage = Predicate.isString(row.with) ? row.with.replace(/\s/g, "").toLowerCase() : "";
    MutableHashMap.set(
      facts.indexes,
      name,
      indexFact(
        row.isUnique === true,
        tableOf(row),
        Predicate.isString(row.method) ? row.method : "btree",
        keys,
        Option.liftPredicate(row.where, Predicate.isString),
        Array.sort(storage.split(",").filter(Boolean), Order.String).join(","),
      ),
    );
  });
  Array.forEach(of("enums"), (row) => {
    MutableHashMap.set(
      facts.enums,
      qualified(row.schema, row.name),
      // SAFETY: drizzle-kit writes an enum's `values` as an array of strings.
      (row.values as globalThis.Array<string>).join(", "),
    );
  });
  Array.forEach(of("extensions"), (row) => {
    MutableHashMap.set(
      facts.extensions,
      globalThis.String(row.name),
      globalThis.String(row.schema),
    );
  });
  Array.forEach(of("views"), (row) => {
    MutableHashMap.set(
      facts.views,
      qualified(row.schema, row.name),
      row.materialized === true ? "materialized" : "",
    );
  });
  Array.forEach(of("schemas"), (row) => {
    if (row.name !== "public") MutableHashSet.add(facts.schemas, globalThis.String(row.name));
  });
  Array.forEach(["sequences", "roles", "policies", "privileges", "procedures"], (type) => {
    Array.forEach(of(type), (row) => {
      unchecked.push(
        `${type.replace(/s$/, "")} ${globalThis.String(row.name ?? row.grantee)}: not modelled`,
      );
    });
  });
  return facts;
};

const compareMaps = (
  what: string,
  declared: ByName,
  actual: ByName,
  out: globalThis.Array<string>,
  /** Keys already reported another way, such as the constraints of a missing table. */
  skip: (key: string, value: string) => boolean = () => false,
) => {
  Array.forEach(declared, ([key, value]) => {
    if (skip(key, value)) return;
    Option.match(MutableHashMap.get(actual, key), {
      onNone: () => out.push(`${what}${key}: declared, but not in the database`),
      onSome: (left) =>
        left !== value &&
        out.push(`${what}${key}: declared ${value || "as is"}, but the database has ${left}`),
    });
  });
  Array.forEach(actual, ([key, left]) => {
    if (skip(key, left)) return;
    if (!MutableHashMap.has(declared, key))
      out.push(`${what}${key}: in the database${left ? ` (${left})` : ""}, but not declared`);
  });
};

const schemas = (from: Names): ByName =>
  MutableHashMap.fromIterable(Array.map([...from], (value) => [value, ""] as const));

/**
 * Compare a declaration, as `Snapshot.fromDatabase` renders it for Postgres,
 * with the state drizzle-kit left, in every schema. Names, types,
 * nullability, defaults, constraints, indexes, enum values and schemas must
 * match; view bodies, CHECK and generated expressions are compared by name
 * only, and what either side cannot describe is listed in `unchecked`.
 */
export const compare = (declared: Snapshot.Snapshot, state: State): Comparison => {
  const unchecked: globalThis.Array<string> = [];
  const differences: globalThis.Array<string> = [];
  const firstFacts = declaredFacts(declared, unchecked);
  const secondFacts = stateFacts(state, unchecked);
  const oneSided = MutableHashSet.empty<string>();
  const tableNames = MutableHashSet.fromIterable([
    ...MutableHashMap.keys(firstFacts.tables),
    ...MutableHashMap.keys(secondFacts.tables),
  ]);
  Array.forEach(tableNames, (name) => {
    const dc = MutableHashMap.get(firstFacts.tables, name);
    const sc = MutableHashMap.get(secondFacts.tables, name);
    if (Option.isNone(sc)) differences.push(`table ${name}: declared, but not in the database`);
    else if (Option.isNone(dc))
      differences.push(`table ${name}: in the database, but not declared`);
    else compareMaps(`column ${name}.`, dc.value, sc.value, differences);
    if (Option.isNone(sc) || Option.isNone(dc)) MutableHashSet.add(oneSided, name);
  });
  const constraintTable = (key: string) =>
    Option.orElse(MutableHashMap.get(firstFacts.constraintTables, key), () =>
      MutableHashMap.get(secondFacts.constraintTables, key),
    );
  // A raw object's own constraint or index is in the database but not declared.
  const ownedByRaw = (name: string) =>
    MutableHashSet.has(firstFacts.raw, name.slice(name.lastIndexOf(".") + 1));
  compareMaps(
    "",
    firstFacts.constraints,
    secondFacts.constraints,
    differences,
    (key) =>
      Option.exists(constraintTable(key), (table) => MutableHashSet.has(oneSided, table)) ||
      (!MutableHashMap.has(firstFacts.constraints, key) &&
        ownedByRaw(/^check (\S+) on /.exec(key)?.[1] ?? "")),
  );
  compareMaps(
    "index ",
    firstFacts.indexes,
    secondFacts.indexes,
    differences,
    (key, value) =>
      MutableHashSet.has(oneSided, /^(?:unique )?on (\S+)/.exec(value)?.[1] ?? "") ||
      (!MutableHashMap.has(firstFacts.indexes, key) && ownedByRaw(key)),
  );
  compareMaps("enum ", firstFacts.enums, secondFacts.enums, differences);
  compareMaps("view ", firstFacts.views, secondFacts.views, differences);
  compareMaps("schema ", schemas(firstFacts.schemas), schemas(secondFacts.schemas), differences);
  if (state.extensions) {
    // An extension declared without a schema may be in any.
    const actual: ByName = MutableHashMap.fromIterable(
      Array.map(
        [...secondFacts.extensions],
        ([name, schema]) =>
          [
            name,
            Option.contains(MutableHashMap.get(firstFacts.extensions, name), "") ? "" : schema,
          ] as const,
      ),
    );
    compareMaps("extension ", firstFacts.extensions, actual, differences);
  } else {
    Array.forEach(MutableHashMap.keys(firstFacts.extensions), (name) => {
      unchecked.push(`extension ${name}: drizzle-kit does not track it, so check it exists`);
    });
  }
  const checks = [...firstFacts.checks].filter((name) =>
    MutableHashSet.has(secondFacts.checks, name),
  );
  if (Array.isReadonlyArrayNonEmpty(checks))
    unchecked.push(`checks (${checks.join(", ")}): expressions are not compared`);
  const generated = [...firstFacts.generated].filter((name) =>
    MutableHashSet.has(secondFacts.generated, name),
  );
  if (Array.isReadonlyArrayNonEmpty(generated))
    unchecked.push(`generated columns (${generated.join(", ")}): expressions are not compared`);
  if (!MutableHashMap.isEmpty(firstFacts.views))
    unchecked.push(
      `views (${[...MutableHashMap.keys(firstFacts.views)].join(", ")}): bodies are not compared`,
    );
  const customs = state.custom;
  if (!customs || Array.isReadonlyArrayEmpty(customs)) return { differences, unchecked };
  // What a custom migration set up is in the database but in no snapshot:
  // a declaration that has it differs from the replayed state only there.
  const customOf = (subject: string) =>
    customs.find(({ touches }) => {
      const [kind, ...rest] = subject.split(" ");
      const name = rest.join(" ");
      return Match.value(kind).pipe(
        Match.when("table", () => HashSet.has(touches.tables, name)),
        Match.when(
          "column",
          () =>
            HashSet.has(touches.columns, name) ||
            HashSet.has(touches.tables, name.slice(0, name.lastIndexOf("."))),
        ),
        Match.when("index", () => HashSet.has(touches.indexes, name)),
        Match.when("enum", () => HashSet.has(touches.enums, name)),
        Match.when("view", () => HashSet.has(touches.views, name)),
        Match.when("schema", () => HashSet.has(touches.schemas, name)),
        Match.orElse(() => {
          return Option.exists(
            constraintTable(subject),
            (table) =>
              HashSet.has(touches.constraintTables, table) || HashSet.has(touches.tables, table),
          );
        }),
      );
    });
  const kept: globalThis.Array<string> = [];
  Array.forEach(differences, (difference) => {
    const match = /^(.*?): declared\b/.exec(difference);
    const custom = match ? customOf(Array.getUnsafe(match, 1)) : undefined;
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
