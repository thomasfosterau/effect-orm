/**
 * SQL rendering. A dialect decides identifier quoting, literals and what
 * `effect/sql`'s own compiler does not know (`noLimit`, `defaultInValues`).
 * The compiler walks expression nodes and collects parameters (still
 * unencoded: encoding is effectful and happens at execution time). Queries
 * run as `effect/sql` fragments, so the driver numbers placeholders; the
 * dialect's `placeholder` is only used for `toSQL()` previews.
 */
import { jsonText } from "./internal/json.ts";
import { definedKeys } from "./internal/defined.ts";
import { DeclarationError } from "./DeclarationError.ts";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import type { FragmentNode, Node, ParamNode } from "./Expr.ts";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Option from "effect/Option";

export interface Dialect {
  readonly name: string;
  readonly quote: (identifier: string) => string;
  readonly placeholder: (index: number) => string;
  /**
   * An encoded parameter as the driver binds it, when that differs from what
   * the codecs encode (SQLite binds booleans as 0/1 and dates as epoch
   * milliseconds).
   */
  readonly bind?: (value: unknown) => unknown;
  /** An already encoded value as a SQL literal, for DDL and view definitions. */
  readonly literal: (value: unknown) => string;
  /** What follows LIMIT when only an OFFSET is given. */
  readonly noLimit: string;
  /** Whether the `DEFAULT` keyword may stand for a value inside INSERT ... VALUES. */
  readonly defaultInValues: boolean;
  /**
   * The statement that starts a top-level transaction with these options,
   * or `Option.none()` for the driver's own. Throws `TransactionOptionsError`
   * for options the database does not support.
   */
  readonly beginTransaction: (options: TransactionOptions) => Option.Option<string>;
}

/**
 * How a top-level transaction runs. Only the outermost transaction takes
 * options: a nested one is a savepoint of it.
 *
 * Postgres takes `isolationLevel`, `accessMode` and `deferrable`, rendered
 * into its `BEGIN`. SQLite transactions are always serializable, so it takes
 * `isolationLevel: "serializable"` (a no-op) and `behavior`, the lock
 * `BEGIN DEFERRED | IMMEDIATE | EXCLUSIVE` takes.
 */
export interface TransactionOptions {
  readonly isolationLevel?:
    | "read uncommitted"
    | "read committed"
    | "repeatable read"
    | "serializable";
  /** Postgres: `READ WRITE` or `READ ONLY`. */
  readonly accessMode?: "read write" | "read only";
  /**
   * Postgres: `DEFERRABLE` / `NOT DEFERRABLE`. A serializable, read-only,
   * deferrable transaction waits for a safe snapshot and then cannot fail
   * with a serialization error.
   */
  readonly deferrable?: boolean;
  /** SQLite: when the transaction takes its locks. */
  readonly behavior?: "deferred" | "immediate" | "exclusive";
}

/** Transaction options the database does not support. */
export class TransactionOptionsError extends Error {
  override readonly name = "TransactionOptionsError";
}

const unsupported = (dialect: string, option: string) =>
  new TransactionOptionsError(`${dialect} does not support the transaction option ${option}`);

const allowed = {
  isolationLevel: ["read uncommitted", "read committed", "repeatable read", "serializable"],
  accessMode: ["read write", "read only"],
  behavior: ["deferred", "immediate", "exclusive"],
} as const;

/** The options are rendered into raw SQL, so reject anything outside the declared values. */
const checkValues = (options: TransactionOptions): void => {
  Array.forEach(["isolationLevel", "accessMode", "behavior"] as const, (key) => {
    const value = options[key];
    // SAFETY: `allowed` lists the accepted values of each option.
    if (value !== undefined && !(allowed[key] as ReadonlyArray<string>).includes(value))
      throw new TransactionOptionsError(`Invalid transaction option ${key}: ${value}`);
  });
  if (options.deferrable !== undefined && !Predicate.isBoolean(options.deferrable))
    throw new TransactionOptionsError(
      `Invalid transaction option deferrable: ${String(options.deferrable)}`,
    );
};

/**
 * Compiled text marks its slots with NUL (`marker`), so text written into it
 * (names, inlined literals, raw parts) must hold none. Postgres refuses NUL
 * in text anyway.
 */
const noNul = (text: string): string => {
  if (text.includes("\u0000")) {
    throw new DeclarationError({
      message: `SQL text can't contain a NUL character: ${jsonText(text)}`,
    });
  }
  return text;
};

const doubleQuote = (id: string) => `"${noNul(id).replace(/"/g, '""')}"`;
const quoteString = (text: string) => `'${noNul(text).replace(/'/g, "''")}'`;

const hex = (bytes: Uint8Array) =>
  globalThis.Array.from(bytes, (index) => index.toString(16).padStart(2, "0")).join("");

const literalWith =
  (
    bool: (b: boolean) => string,
    bytes: (b: Uint8Array) => string,
    nonFinite: (n: number) => string,
  ) =>
  (value: unknown): string => {
    if (value === null || value === undefined) return "NULL";
    if (Predicate.isNumber(value))
      // String(-0) is "0", which loses the sign a REAL keeps.
      return Number.isFinite(value)
        ? Object.is(value, -0)
          ? "-0.0"
          : String(value)
        : nonFinite(value);
    if (Predicate.isBigInt(value)) return String(value);
    if (Predicate.isBoolean(value)) return bool(value);
    if (value instanceof Date) return quoteString(value.toISOString());
    if (value instanceof Uint8Array) return bytes(value);
    return quoteString(Predicate.isString(value) ? value : jsonText(value));
  };

/** SQLite reads an overflowing REAL literal as ±Inf, and has no NaN (it stores NULL). */
const sqliteNonFinite = (count: number): string => {
  if (Number.isNaN(count)) throw new DeclarationError({ message: "SQLite has no NaN literal" });
  return count > 0 ? "9e999" : "-9e999";
};

export const sqlite: Dialect = {
  name: "sqlite",
  quote: doubleQuote,
  placeholder: () => "?",
  bind: (value) =>
    Predicate.isBoolean(value) ? (value ? 1 : 0) : value instanceof Date ? value.getTime() : value,
  literal: (value) =>
    value instanceof Date
      ? String(value.getTime())
      : literalWith(
          (flag) => (flag ? "1" : "0"),
          (bytes) => `X'${hex(bytes)}'`,
          sqliteNonFinite,
        )(value),
  noLimit: "-1",
  defaultInValues: false,
  beginTransaction: (options) => {
    checkValues(options);
    if (options.isolationLevel !== undefined && options.isolationLevel !== "serializable")
      throw unsupported("SQLite", `isolationLevel "${options.isolationLevel}"`);
    if (options.accessMode !== undefined)
      throw unsupported("SQLite", `accessMode "${options.accessMode}"`);
    if (options.deferrable !== undefined) throw unsupported("SQLite", "deferrable");
    return Option.map(
      Option.fromUndefinedOr(options.behavior),
      (right) => `BEGIN ${right.toUpperCase()}`,
    );
  },
};

const pgElementText = (value: unknown): string =>
  // oxlint-disable-next-line typescript/no-base-to-string -- the Date and object cases are handled above, so only primitives reach String, and those never use Object's default toString.
  value instanceof Date
    ? value.toISOString()
    : Predicate.isObjectOrArray(value)
      ? jsonText(value)
      : String(value);

/** A Postgres array value in its text form: `{"a","b"}`, nested for more dimensions. */
const pgArrayText = (values: ReadonlyArray<unknown>): string =>
  `{${values
    .map((value) =>
      value === null || value === undefined
        ? "NULL"
        : globalThis.Array.isArray(value)
          ? pgArrayText(value)
          : `"${pgElementText(value).replace(/["\\]/g, "\\$&")}"`,
    )
    .join(",")}}`;

const pgLiteral = literalWith(
  (flag) => (flag ? "TRUE" : "FALSE"),
  (bytes) => `'\\x${hex(bytes)}'::bytea`,
  (count) => `'${String(count)}'::float8`,
);

export const postgres: Dialect = {
  name: "postgres",
  quote: doubleQuote,
  placeholder: (index) => `$${index + 1}`,
  literal: (value) =>
    globalThis.Array.isArray(value) ? quoteString(pgArrayText(value)) : pgLiteral(value),
  noLimit: "ALL",
  defaultInValues: true,
  beginTransaction: (options) => {
    checkValues(options);
    if (options.behavior !== undefined)
      throw unsupported("Postgres", `behavior "${options.behavior}"`);
    const modes: globalThis.Array<string> = [];
    if (options.isolationLevel !== undefined)
      modes.push(`ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}`);
    if (options.accessMode !== undefined) modes.push(options.accessMode.toUpperCase());
    if (options.deferrable !== undefined)
      modes.push(options.deferrable ? "DEFERRABLE" : "NOT DEFERRABLE");
    return Array.isReadonlyArrayEmpty(modes)
      ? Option.none()
      : Option.some(`BEGIN ${modes.join(", ")}`);
  },
};

/** An identity string for an object in a namespace (Postgres schema): `core.node`, or `node`. */
export const qualifiedName = (namespace: Option.Option<string>, name: string): string =>
  Option.match(namespace, { onNone: () => name, onSome: (schema) => `${schema}.${name}` });

/** A quoted, namespace-qualified name: `"core"."node"`. */
export const quoteQualified = (
  dialect: Dialect,
  namespace: Option.Option<string>,
  name: string,
): string =>
  Option.match(namespace, {
    onNone: () => dialect.quote(name),
    onSome: (schema) => `${dialect.quote(schema)}.${dialect.quote(name)}`,
  });

/** A parameter or an embedded Effect fragment, in the order they appear. */
export type Slot = ParamNode | FragmentNode;

/**
 * A compiled statement. `text` is the SQL with a marker where each slot goes;
 * `sql` and `params` are the preview for this dialect (placeholders numbered,
 * parameters unencoded). Execution turns `text` and the encoded slots into an
 * `effect/sql` `Statement.Fragment`, so the driver numbers and binds them.
 */
export interface Compiled {
  /** How the dialect binds an encoded parameter (see `Dialect.bind`). */
  readonly bind?: (value: unknown) => unknown;
  readonly text: string;
  readonly slots: ReadonlyArray<Slot>;
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
}

// oxlint-disable-next-line no-control-regex -- NUL cannot appear in SQL text
const MARKER = /\u0000(\d+)\u0000/g;
const marker = (index: number) => `\u0000${index}\u0000`;

/** Split compiled text around its slots: text, slot, text, ..., text. */
export const splitSlots = <A>(
  compiled: Compiled,
  onText: (text: string) => A,
  onSlot: (slot: Slot, index: number) => A,
): globalThis.Array<A> => {
  const out: globalThis.Array<A> = [];
  let last = 0;
  Array.forEach(compiled.text.matchAll(MARKER), (match) => {
    if (match.index > last) out.push(onText(compiled.text.slice(last, match.index)));
    const index = Number(match[1]);
    const slot = compiled.slots[index];
    if (slot === undefined)
      throw new DeclarationError({ message: `Compiled SQL refers to a missing slot ${index}` });
    out.push(onSlot(slot, index));
    last = match.index + match[0].length;
  });
  if (last < compiled.text.length) out.push(onText(compiled.text.slice(last)));
  return out;
};

/** Render an Effect fragment's segments for a preview or an inlined definition. */
const renderFragment = (
  dialect: Dialect,
  fragment: Statement.Fragment,
  bind: (value: unknown) => string,
  strict: boolean,
): string =>
  fragment.segments
    .map((segment) => {
      switch (segment._tag) {
        case "Literal":
          if (segment.params?.length && strict)
            throw new DeclarationError({
              message: "An Effect fragment with literal parameters cannot be inlined",
            });
          // A literal's own placeholders are already in its text.
          Array.forEach(segment.params ?? [], (part) => {
            bind(part);
          });
          return segment.value;
        case "Identifier":
          return dialect.quote(segment.value);
        case "Parameter":
          return bind(segment.value);
        case "ArrayHelper":
          return `(${segment.value.map(bind).join(", ")})`;
        default:
          // Helpers and custom types are compiled by the driver; a preview
          // shows where they go.
          if (strict)
            throw new DeclarationError({
              message: `An Effect fragment with a ${segment._tag} cannot be inlined`,
            });
          return `/* ${segment._tag} */`;
      }
    })
    .join("");

/**
 * A compiled statement as plain SQL, its parameters encoded and inlined as
 * literals: for statements that live inside DDL (view queries, function
 * bodies). Embedded Effect fragments must have no parameters of their own.
 */
export const inlineSql = (compiled: Compiled, dialect: Dialect): string =>
  splitSlots(
    compiled,
    (text) => text,
    (slot) =>
      Predicate.isTagged(slot, "Param")
        ? dialect.literal(Schema.encodeUnknownSync(slot.encoder)(slot.value))
        : renderFragment(dialect, slot.fragment, (value) => dialect.literal(value), true),
  ).join("");

export class Compiler {
  readonly slots: globalThis.Array<Slot> = [];
  /** The common table expressions in scope (`WITH`): rendered by name in FROM / JOIN. */
  readonly ctes = new WeakSet<object>();
  /** How many subqueries enclose what is being rendered. */
  private depth = 0;
  /** With `inline`, parameters are encoded and rendered as literals (for views). */
  constructor(
    readonly dialect: Dialect,
    readonly inline = false,
  ) {}

  quote(id: string): string {
    return this.dialect.quote(id);
  }

  /** Whether a subquery is being rendered, rather than the statement itself. */
  get nested(): boolean {
    return this.depth > 0;
  }

  /** Render a node. `qualify: false` drops the table prefix from column refs. */
  node(node: Node, qualify = true): string {
    switch (node._tag) {
      case "Column":
        return qualify
          ? `${this.quote(node.table)}.${this.quote(node.name)}`
          : this.quote(node.name);
      case "Param":
        if (this.inline)
          return this.dialect.literal(Schema.encodeUnknownSync(node.encoder)(node.value));
        this.slots.push(node);
        return marker(this.slots.length - 1);
      case "Fragment":
        if (this.inline)
          return renderFragment(
            this.dialect,
            node.fragment,
            (value) => this.dialect.literal(value),
            true,
          );
        this.slots.push(node);
        return marker(this.slots.length - 1);
      case "Raw":
        return node.parts
          .map((part) => (Predicate.isString(part) ? noNul(part) : this.node(part, qualify)))
          .join("");
      case "Identifier":
        return this.quote(node.name);
      case "Subquery": {
        this.depth += 1;
        const sql = node.render(this);
        this.depth -= 1;
        return sql;
      }
      case "Variant": {
        const variant = node.variants[this.dialect.name];
        if (!variant)
          throw new DeclarationError({
            message: `This expression is not supported on ${this.dialect.name}`,
          });
        return this.node(variant, qualify);
      }
    }
  }

  done(text: string): Compiled {
    const params: globalThis.Array<unknown> = [];
    const bind = (value: unknown) => {
      params.push(value);
      return this.dialect.placeholder(params.length - 1);
    };
    const partial = { text, slots: this.slots, sql: "", params };
    const sql = splitSlots(
      partial,
      (target) => target,
      (slot) =>
        Predicate.isTagged(slot, "Param")
          ? bind(slot.value)
          : renderFragment(this.dialect, slot.fragment, bind, false),
    ).join("");
    return { ...partial, sql, ...definedKeys({ bind: this.dialect.bind }) };
  }
}

// ---------------------------------------------------------------------------
// Dialects in types
// ---------------------------------------------------------------------------

/**
 * Dialect-only syntax is checked when the code is type checked, not when the
 * SQL is compiled.
 *
 * A column type of a dialect package records its dialect on its codec
 * (`Dialect.Of<"postgres">`), so a table knows its dialect from its columns.
 * An expression or clause that only one dialect has carries a marker among
 * its tables (`Dialect.PostgresOnly`), which a query accepts only when one of
 * its tables belongs to that dialect and none to the other. Tables made of
 * only core (portable) columns accept standard SQL alone; `Pg.Table.of(t)` or
 * `Sqlite.Table.of(t)` marks such a table as a dialect's.
 *
 *     Search.matches(docs.search, q)        // Expr<boolean, "docs" | Dialect.PostgresOnly>
 *     db.select().from(sqliteTable).where(Search.matches(...)) // type error
 */
export const OfTypeId: unique symbol = Symbol.for("effect-orm/Dialect/Of");
export type OfTypeId = typeof OfTypeId;

/** The dialects with syntax of their own. */
export type Name = "postgres" | "sqlite";

/** A codec (or anything) of dialect `D`: a phantom, never present at run time. */
export interface Of<D extends Name> {
  readonly [OfTypeId]: { readonly [K in D]: true };
}

/** The dialects `A` is of. */
export type DialectsOf<A> = A extends { readonly [OfTypeId]: infer M } ? keyof M & Name : never;

/** The marker of syntax only Postgres has, among an expression's tables. */
export type PostgresOnly = "(Postgres only)";
/** The marker of syntax only SQLite has, among an expression's tables. */
export type SqliteOnly = "(SQLite only)";

/** The marker of syntax only `D` has. */
export type Only<D extends Name> = D extends "postgres" ? PostgresOnly : SqliteOnly;

/**
 * The dialect-only markers a query over tables of dialects `D` accepts: a
 * dialect's own syntax needs one of its tables, and no table of another
 * dialect. Tables of only dialect-neutral columns accept standard SQL alone.
 */
export type Allowed<D extends string> = 0 extends 1 & D
  ? PostgresOnly | SqliteOnly
  : | ("postgres" extends D ? ("sqlite" extends D ? never : PostgresOnly) : never)
    | ("sqlite" extends D ? ("postgres" extends D ? never : SqliteOnly) : never);

/** `A`, of dialect `D` as well. */
export type With<A, D extends Name> = A & Of<D>;
