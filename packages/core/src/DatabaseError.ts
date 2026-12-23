/**
 * Typed constraint violations.
 *
 * `effect/sql` fails every statement with a `SqlError` whose `reason` says
 * what went wrong (`UniqueViolation`, `SerializationError`, `DeadlockError`,
 * `isRetryable`...). For constraints it stops short: a foreign key, not-null,
 * check or exclusion violation is a bare `ConstraintError`, and on SQLite a
 * primary key violation is one too. The details are in the driver's error:
 * Postgres sends the SQLSTATE with `constraint`, `table`, `column`, `schema`
 * and `detail` fields, SQLite an extended result code and a message.
 *
 * Writes (`insert`, `update`, `delete`, their `.returning()`, `db.batch`)
 * turn those failures into one of the errors below, so they can be told
 * apart with `Effect.catchTag`:
 *
 *     db.insert(users).values(u).pipe(
 *       Effect.catchTag("UniqueViolation", (e) =>
 *         e.constraint === "users_email_key" ? Effect.fail(new EmailTaken()) : Effect.fail(e),
 *       ),
 *     )
 *
 * or mapped by constraint name with {@link mapConstraint}. On SQLite, which
 * does not report constraint names, the name is looked up in the table's
 * declaration, so `users_email_key` names the same constraint on both
 * dialects. Every other failure (serialization, deadlock, timeouts,
 * connection) stays a `SqlError` with `effect/sql`'s reason; see
 * {@link isRetryable}.
 */
import * as Option from "effect/Option";
import * as HashSet from "effect/HashSet";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isSqlError, SqlError } from "effect/sql/SqlError";
import * as Constraint from "./Constraint.ts";
import type { Dialect } from "./Dialect.ts";
import * as Table from "./Table.ts";
import * as Array from "effect/Array";
import * as String from "effect/String";
import * as Record from "effect/Record";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const fields = {
  /**
   * The constraint's name. Postgres always reports it, except for not-null
   * violations. SQLite reports none: for unique and primary keys it is looked
   * up in the table's declaration, and a check constraint's is parsed from
   * the message. Unknown for foreign keys on SQLite.
   */
  constraint: Schema.OptionFromOptionalKey(Schema.String),
  /** The table the violating row belongs to (the referencing table for foreign keys). */
  table: Schema.OptionFromOptionalKey(Schema.String),
  /** The table's Postgres schema. */
  schema: Schema.OptionFromOptionalKey(Schema.String),
  /** The constrained columns of `table`, by database name, when known. */
  columns: Schema.Array(Schema.String),
  /** Postgres's `DETAIL`, e.g. `Key (email)=(ada@example.com) already exists.` */
  detail: Schema.OptionFromOptionalKey(Schema.String),
  /** The driver's error, as `effect/sql` reported it. */
  cause: SqlError,
};

const describe = (self: {
  readonly _tag: string;
  readonly constraint: Option.Option<string>;
  readonly table: Option.Option<string>;
  readonly cause: SqlError;
}) => {
  const original = self.cause.reason.cause;
  if (Predicate.hasProperty(original, "message")) return globalThis.String(original.message);
  const table = Option.match(self.table, { onNone: () => "", onSome: (t) => ` on ${t}` });
  const constraint = Option.match(self.constraint, { onNone: () => "", onSome: (c) => ` (${c})` });
  return `${self._tag}${table}${constraint}`;
};

/** A row would duplicate a unique constraint's or a primary key's key. */
export class UniqueViolation extends Schema.TaggedError<UniqueViolation>(
  "effect-orm/UniqueViolation",
)("UniqueViolation", fields) {
  override get message() {
    return describe(this);
  }
}

/** A row references a missing row, or a row still referenced would go. */
export class ForeignKeyViolation extends Schema.TaggedError<ForeignKeyViolation>(
  "effect-orm/ForeignKeyViolation",
)("ForeignKeyViolation", fields) {
  override get message() {
    return describe(this);
  }
}

/** A `NOT NULL` column would be `NULL`. `columns` names it. */
export class NotNullViolation extends Schema.TaggedError<NotNullViolation>(
  "effect-orm/NotNullViolation",
)("NotNullViolation", fields) {
  override get message() {
    return describe(this);
  }
}

/** A row fails a check constraint. */
export class CheckViolation extends Schema.TaggedError<CheckViolation>("effect-orm/CheckViolation")(
  "CheckViolation",
  fields,
) {
  override get message() {
    return describe(this);
  }
}

/** A row conflicts with another under an exclusion constraint (Postgres). */
export class ExclusionViolation extends Schema.TaggedError<ExclusionViolation>(
  "effect-orm/ExclusionViolation",
)("ExclusionViolation", fields) {
  override get message() {
    return describe(this);
  }
}

/** Any of the constraint violations a write can fail with. */
export type ConstraintViolation =
  | UniqueViolation
  | ForeignKeyViolation
  | NotNullViolation
  | CheckViolation
  | ExclusionViolation;

/** The constraint violations as one schema, e.g. for an `HttpApi` error. */
export const ConstraintViolation: Schema.Union<
  [
    typeof UniqueViolation,
    typeof ForeignKeyViolation,
    typeof NotNullViolation,
    typeof CheckViolation,
    typeof ExclusionViolation,
  ]
> = Schema.Union([
  UniqueViolation,
  ForeignKeyViolation,
  NotNullViolation,
  CheckViolation,
  ExclusionViolation,
]);

const violationTags: HashSet.HashSet<string> = HashSet.fromIterable([
  "UniqueViolation",
  "ForeignKeyViolation",
  "NotNullViolation",
  "CheckViolation",
  "ExclusionViolation",
]);

export const isConstraintViolation = (u: unknown): u is ConstraintViolation =>
  u instanceof UniqueViolation ||
  u instanceof ForeignKeyViolation ||
  u instanceof NotNullViolation ||
  u instanceof CheckViolation ||
  u instanceof ExclusionViolation ||
  (Predicate.hasProperty(u, "_tag") &&
    Predicate.isString(u._tag) &&
    HashSet.has(violationTags, u._tag) &&
    Predicate.hasProperty(u, "cause") &&
    isSqlError(u.cause));

/**
 * Whether running the statement again may succeed: a `SqlError` whose
 * reason is a serialization failure, deadlock, lock or statement timeout, or
 * lost connection. For `Effect.retry`:
 *
 *     db.transaction(transfer).pipe(
 *       Effect.retry({ while: DatabaseError.isRetryable, times: 3 }),
 *     )
 */
export const isRetryable = (cause: unknown): boolean => isSqlError(cause) && cause.isRetryable;

// ---------------------------------------------------------------------------
// Mapping to domain errors
// ---------------------------------------------------------------------------

type Handlers = Readonly<globalThis.Record<string, (violation: ConstraintViolation) => unknown>>;

/**
 * Turn violations of named constraints into your own errors. Other
 * violations, and every other error, pass through unchanged.
 *
 *     db.insert(users).values(u).pipe(
 *       DatabaseError.mapConstraint({
 *         users_email_key: () => new EmailTaken({ email: u.email }),
 *         posts_author_id_fkey: () => new NoSuchAuthor(),
 *       }),
 *     )
 */
export const mapConstraint =
  <const H extends Handlers>(handlers: H) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | ReturnType<H[keyof H]>, R> =>
    Effect.mapError(self, (e): E | ReturnType<H[keyof H]> => {
      if (!isConstraintViolation(e) || Option.isNone(e.constraint)) return e;
      const name = e.constraint.value;
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      // SAFETY: `handler` is the handler of `H` for this constraint.
      return handler ? (handler(e) as ReturnType<H[keyof H]>) : e;
    });

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

type Kind = "unique" | "foreignKey" | "notNull" | "check" | "exclusion";

const classes = {
  unique: UniqueViolation,
  foreignKey: ForeignKeyViolation,
  notNull: NotNullViolation,
  check: CheckViolation,
  exclusion: ExclusionViolation,
} as const;

interface Parsed {
  readonly kind: Kind;
  readonly constraint: Option.Option<string>;
  readonly table: Option.Option<string>;
  readonly schema: Option.Option<string>;
  readonly columns: ReadonlyArray<string>;
  readonly detail: Option.Option<string>;
  /** SQLite primary key: the name is the table's primary key's. */
  readonly primaryKey: boolean;
}

const makeParsed = (kind: Kind, given: Partial<Omit<Parsed, "kind">> = {}): Parsed => ({
  kind,
  constraint: Option.none(),
  table: Option.none(),
  schema: Option.none(),
  columns: [],
  detail: Option.none(),
  primaryKey: false,
  ...given,
});

/** A constraint as the database names it, with its columns. */
interface Known {
  readonly type: "primaryKey" | "unique" | "foreignKey" | "check" | "exclude";
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
}

const known = new WeakMap<Table.AnyTable, ReadonlyArray<Known>>();

/** Every constraint the table declares, on its columns or in `Table.make`'s third argument. */
const knownConstraints = (table: Table.AnyTable, dialect: Dialect): ReadonlyArray<Known> => {
  let list = known.get(table);
  if (list) return list;
  const m = Table.meta(table);
  const out: globalThis.Array<Known> = [];
  Array.forEach(Record.values(m.columns), (col) => {
    const cfg = col.config;
    if (cfg.primaryKey)
      out.push({
        type: "primaryKey",
        name: Constraint.defaultName(m.sqlName, "primaryKey", [col.name]),
        columns: [col.name],
      });
    if (cfg.unique)
      out.push({
        type: "unique",
        name: Constraint.defaultName(m.sqlName, "unique", [col.name]),
        columns: [col.name],
      });
    if (cfg.references)
      out.push({
        type: "foreignKey",
        name:
          cfg.referenceOptions?.name ?? Constraint.defaultName(m.sqlName, "foreignKey", [col.name]),
        columns: [col.name],
      });
  });
  Array.forEach(Table.constraints(table), (c) => {
    const s = Constraint.snapshot(c, m.name, m.sqlName, dialect);
    out.push({ type: s.type, name: s.name, columns: "columns" in s ? s.columns : [] });
  });
  list = out;
  known.set(table, list);
  return list;
};

const str = (u: unknown, key: string): Option.Option<string> =>
  Predicate.hasProperty(u, key)
    ? Option.filter(
        Option.some(u[key]),
        (v): v is string => Predicate.isString(v) && String.isNonEmpty(v),
      )
    : Option.none();

/** `Key (a, b)=(1, 2) already exists.` → `["a", "b"]`. Names are unquoted when quoted. */
const detailColumns = (detail: string): ReadonlyArray<string> => {
  const keys = detail.match(/^Key \((.*?)\)=\(/)?.[1];
  if (keys === undefined) return [];
  return keys.split(", ").map((c) => (/^".*"$/.test(c) ? c.slice(1, -1).replace(/""/g, '"') : c));
};

const pgKinds = HashMap.make<ReadonlyArray<readonly [string, Kind]>>(
  ["23505", "unique"],
  ["23503", "foreignKey"],
  ["23001", "foreignKey"],
  ["23502", "notNull"],
  ["23514", "check"],
  ["23P01", "exclusion"],
);

/** Postgres (`sql-pg`, `sql-pglite`): SQLSTATE and the error's fields. */
const parsePostgres = (cause: unknown): Option.Option<Parsed> =>
  Option.map(
    Option.flatMap(str(cause, "code"), (code) => HashMap.get(pgKinds, code)),
    (kind) => {
      const detail = str(cause, "detail");
      return makeParsed(kind, {
        constraint: str(cause, "constraint"),
        table: str(cause, "table"),
        schema: str(cause, "schema"),
        // `Key (...)` names the referenced table's columns when a delete or
        // update breaks a foreign key, not `table`'s.
        columns: Option.match(str(cause, "column"), {
          onSome: (column) => [column],
          onNone: () =>
            Option.match(detail, {
              onNone: () => [],
              onSome: (d) => (d.includes("is still referenced from table") ? [] : detailColumns(d)),
            }),
        }),
        detail,
      });
    },
  );

/** SQLite extended result codes. */
const SQLITE_CONSTRAINT_CHECK = 275;
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
const SQLITE_CONSTRAINT_NOTNULL = 1299;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const sqliteCodes = HashMap.fromIterable<string, number>(
  Record.toEntries({
    SQLITE_CONSTRAINT_CHECK,
    SQLITE_CONSTRAINT_FOREIGNKEY,
    SQLITE_CONSTRAINT_NOTNULL,
    SQLITE_CONSTRAINT_PRIMARYKEY,
    SQLITE_CONSTRAINT_UNIQUE,
  }),
);

/** The first of the driver's code fields that holds a SQLite result code. */
const sqliteCode = (cause: unknown): Option.Option<number> =>
  Array.findFirst(["errcode", "errno", "code", "extendedCode"], (key) => {
    if (!Predicate.hasProperty(cause, key)) return Option.none();
    const v = cause[key];
    if (Predicate.isNumber(v)) return Option.some(v);
    return Predicate.isString(v) ? HashMap.get(sqliteCodes, v) : Option.none();
  });

/** `u.a, u.b` → table `u`, columns `a`, `b`. */
const sqliteColumns = (list: string) => {
  const parts = list.split(", ").map((p) => {
    const dot = p.lastIndexOf(".");
    return dot === -1 ? { column: p } : { table: p.slice(0, dot), column: p.slice(dot + 1) };
  });
  return {
    table: Option.flatMap(Array.head(parts), (p) => Option.fromUndefinedOr(p.table)),
    columns: parts.map((p) => p.column),
  };
};

/**
 * SQLite (`sql-sqlite-node`, libsql, D1): the extended result code where the
 * driver gives one, and the message, whose wording SQLite has kept stable:
 * `UNIQUE constraint failed: users.email`, `NOT NULL constraint failed:
 * users.email`, `CHECK constraint failed: users_age_check`, `FOREIGN KEY
 * constraint failed`.
 */
const parseSqlite = (cause: unknown): Option.Option<Parsed> => {
  const message = Option.getOrElse(str(cause, "message"), () => "");
  const code = sqliteCode(cause);
  const is = (expected: number) => Option.contains(code, expected);
  const after = (prefix: string): Option.Option<string> => {
    const i = message.indexOf(prefix);
    return i === -1 ? Option.none() : Option.some(message.slice(i + prefix.length).trim());
  };
  const unique = after("UNIQUE constraint failed:");
  if (is(SQLITE_CONSTRAINT_UNIQUE) || is(SQLITE_CONSTRAINT_PRIMARYKEY) || Option.isSome(unique)) {
    const text = Option.getOrElse(unique, () => "");
    const index = text.match(/^index '(.*)'$/);
    if (index)
      return Option.some(makeParsed("unique", { constraint: Option.fromUndefinedOr(index[1]) }));
    return Option.some(
      makeParsed("unique", {
        ...sqliteColumns(text),
        primaryKey: is(SQLITE_CONSTRAINT_PRIMARYKEY),
      }),
    );
  }
  const notNull = after("NOT NULL constraint failed:");
  if (is(SQLITE_CONSTRAINT_NOTNULL) || Option.isSome(notNull))
    return Option.some(makeParsed("notNull", sqliteColumns(Option.getOrElse(notNull, () => ""))));
  const check = after("CHECK constraint failed:");
  if (is(SQLITE_CONSTRAINT_CHECK) || Option.isSome(check))
    // Named checks report their name; unnamed ones their expression.
    return Option.some(
      makeParsed("check", { constraint: Option.filter(check, (c) => /^\w+$/.test(c)) }),
    );
  if (is(SQLITE_CONSTRAINT_FOREIGNKEY) || message.includes("FOREIGN KEY constraint failed"))
    return Option.some(makeParsed("foreignKey"));
  return Option.none();
};

const sameColumns = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((c) => b.includes(c));

/** Fill in what the database left out from the tables' declarations. */
const resolve = (
  parsed: Parsed,
  tables: ReadonlyArray<Table.AnyTable>,
  dialect: Dialect,
): Parsed => {
  const candidates = tables.filter((t) =>
    Option.match(parsed.table, { onNone: () => true, onSome: (n) => Table.meta(t).sqlName === n }),
  );
  const constraints = candidates.flatMap((t) => knownConstraints(t, dialect));
  if (Option.isSome(parsed.constraint)) {
    if (Array.isReadonlyArrayNonEmpty(parsed.columns)) return parsed;
    const name = parsed.constraint.value;
    const match = constraints.find((c) => c.name === name);
    return match ? { ...parsed, columns: match.columns } : parsed;
  }
  if (parsed.kind !== "unique" || Array.isReadonlyArrayEmpty(parsed.columns)) return parsed;
  const match = constraints.find(
    (c) =>
      (parsed.primaryKey
        ? c.type === "primaryKey"
        : c.type === "unique" || c.type === "primaryKey") && sameColumns(c.columns, parsed.columns),
  );
  if (match) return { ...parsed, constraint: Option.some(match.name) };
  // An undeclared table, or a key SQLite made from `INTEGER PRIMARY KEY`.
  return parsed.primaryKey && Option.isSome(parsed.table)
    ? {
        ...parsed,
        constraint: Option.some(Constraint.defaultName(parsed.table.value, "primaryKey", [])),
      }
    : parsed;
};

/**
 * The constraint violation a `SqlError` reports, if it is one. `tables` are
 * the tables the statement writes, whose declarations name the constraints
 * SQLite does not.
 */
export const fromSqlError = (
  error: SqlError,
  dialect: Dialect,
  tables: ReadonlyArray<Table.AnyTable> = [],
): Option.Option<ConstraintViolation> => {
  const reason = error.reason;
  if (
    !Predicate.isTagged(reason, "UniqueViolation") &&
    !Predicate.isTagged(reason, "ConstraintError")
  )
    return Option.none();
  return Option.map(
    dialect.name === "postgres" ? parsePostgres(reason.cause) : parseSqlite(reason.cause),
    (found) => {
      const p = resolve(found, tables, dialect);
      return new classes[p.kind]({
        constraint: p.constraint,
        table: p.table,
        schema: p.schema,
        columns: p.columns,
        detail: p.detail,
        cause: error,
      });
    },
  );
};

/**
 * Turn a write's `SqlError`s that report constraint violations into
 * {@link ConstraintViolation}s.
 *
 * @internal
 */
export const classify =
  (dialect: Dialect, tables: ReadonlyArray<Table.AnyTable>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | ConstraintViolation, R> =>
    Effect.mapError(self, (e): E | ConstraintViolation =>
      isSqlError(e) ? Option.getOrElse(fromSqlError(e, dialect, tables), () => e) : e,
    );
