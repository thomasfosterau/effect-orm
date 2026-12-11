/**
 * SQL rendering. A dialect decides identifier quoting, literals and what
 * `effect/sql`'s own compiler does not know (`noLimit`, `defaultInValues`).
 * The compiler walks expression nodes and collects parameters (still
 * unencoded: encoding is effectful and happens at execution time). Queries
 * run as `effect/sql` fragments, so the driver numbers placeholders; the
 * dialect's `placeholder` is only used for `toSQL()` previews.
 */
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import type { FragmentNode, Node, ParamNode } from "./Expr.ts";

export interface Dialect {
  readonly name: string;
  readonly quote: (identifier: string) => string;
  readonly placeholder: (index: number) => string;
  /** An already encoded value as a SQL literal, for DDL and view definitions. */
  readonly literal: (value: unknown) => string;
  /** What follows LIMIT when only an OFFSET is given. */
  readonly noLimit: string;
  /** Whether the `DEFAULT` keyword may stand for a value inside INSERT ... VALUES. */
  readonly defaultInValues: boolean;
  /**
   * The statement that starts a top-level transaction with these options,
   * or `undefined` for the driver's own. Throws `TransactionOptionsError`
   * for options the database does not support.
   */
  readonly beginTransaction: (options: TransactionOptions) => string | undefined;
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
    | "serializable"
    | undefined;
  /** Postgres: `READ WRITE` or `READ ONLY`. */
  readonly accessMode?: "read write" | "read only" | undefined;
  /**
   * Postgres: `DEFERRABLE` / `NOT DEFERRABLE`. A serializable, read-only,
   * deferrable transaction waits for a safe snapshot and then cannot fail
   * with a serialization error.
   */
  readonly deferrable?: boolean | undefined;
  /** SQLite: when the transaction takes its locks. */
  readonly behavior?: "deferred" | "immediate" | "exclusive" | undefined;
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
  for (const key of ["isolationLevel", "accessMode", "behavior"] as const) {
    const value = options[key];
    if (value !== undefined && !(allowed[key] as ReadonlyArray<string>).includes(value))
      throw new TransactionOptionsError(`Invalid transaction option ${key}: ${String(value)}`);
  }
  if (options.deferrable !== undefined && typeof options.deferrable !== "boolean")
    throw new TransactionOptionsError(
      `Invalid transaction option deferrable: ${String(options.deferrable)}`,
    );
};

const doubleQuote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const quoteString = (text: string) => `'${text.replace(/'/g, "''")}'`;

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const literalWith =
  (bool: (b: boolean) => string, bytes: (b: Uint8Array) => string) =>
  (value: unknown): string => {
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    if (typeof value === "boolean") return bool(value);
    if (value instanceof Date) return quoteString(value.toISOString());
    if (value instanceof Uint8Array) return bytes(value);
    return quoteString(typeof value === "string" ? value : JSON.stringify(value));
  };

export const sqlite: Dialect = {
  name: "sqlite",
  quote: doubleQuote,
  placeholder: () => "?",
  literal: literalWith(
    (b) => (b ? "1" : "0"),
    (b) => `X'${hex(b)}'`,
  ),
  noLimit: "-1",
  defaultInValues: false,
  beginTransaction: (options) => {
    checkValues(options);
    if (options.isolationLevel !== undefined && options.isolationLevel !== "serializable")
      throw unsupported("SQLite", `isolationLevel "${options.isolationLevel}"`);
    if (options.accessMode !== undefined)
      throw unsupported("SQLite", `accessMode "${options.accessMode}"`);
    if (options.deferrable !== undefined) throw unsupported("SQLite", "deferrable");
    return options.behavior === undefined ? undefined : `BEGIN ${options.behavior.toUpperCase()}`;
  },
};

const pgElementText = (v: unknown): string =>
  v instanceof Date
    ? v.toISOString()
    : typeof v === "object"
      ? JSON.stringify(v)
      : String(v as string | number | bigint | boolean);

/** A Postgres array value in its text form: `{"a","b"}`, nested for more dimensions. */
const pgArrayText = (values: ReadonlyArray<unknown>): string =>
  `{${values
    .map((v) =>
      v === null || v === undefined
        ? "NULL"
        : Array.isArray(v)
          ? pgArrayText(v)
          : `"${pgElementText(v).replace(/["\\]/g, "\\$&")}"`,
    )
    .join(",")}}`;

const pgLiteral = literalWith(
  (b) => (b ? "TRUE" : "FALSE"),
  (b) => `'\\x${hex(b)}'::bytea`,
);

export const postgres: Dialect = {
  name: "postgres",
  quote: doubleQuote,
  placeholder: (i) => `$${i + 1}`,
  literal: (value) => (Array.isArray(value) ? quoteString(pgArrayText(value)) : pgLiteral(value)),
  noLimit: "ALL",
  defaultInValues: true,
  beginTransaction: (options) => {
    checkValues(options);
    if (options.behavior !== undefined)
      throw unsupported("Postgres", `behavior "${options.behavior}"`);
    const modes: Array<string> = [];
    if (options.isolationLevel !== undefined)
      modes.push(`ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}`);
    if (options.accessMode !== undefined) modes.push(options.accessMode.toUpperCase());
    if (options.deferrable !== undefined)
      modes.push(options.deferrable ? "DEFERRABLE" : "NOT DEFERRABLE");
    return modes.length === 0 ? undefined : `BEGIN ${modes.join(", ")}`;
  },
};

/** An identity string for an object in a namespace (Postgres schema): `core.node`, or `node`. */
export const qualifiedName = (namespace: string | undefined, name: string): string =>
  namespace === undefined ? name : `${namespace}.${name}`;

/** A quoted, namespace-qualified name: `"core"."node"`. */
export const quoteQualified = (
  dialect: Dialect,
  namespace: string | undefined,
  name: string,
): string =>
  namespace === undefined
    ? dialect.quote(name)
    : `${dialect.quote(namespace)}.${dialect.quote(name)}`;

/** A parameter or an embedded Effect fragment, in the order they appear. */
export type Slot = ParamNode | FragmentNode;

/**
 * A compiled statement. `text` is the SQL with a marker where each slot goes;
 * `sql` and `params` are the preview for this dialect (placeholders numbered,
 * parameters unencoded). Execution turns `text` and the encoded slots into an
 * `effect/sql` `Statement.Fragment`, so the driver numbers and binds them.
 */
export interface Compiled {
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
): Array<A> => {
  const out: Array<A> = [];
  let last = 0;
  for (const m of compiled.text.matchAll(MARKER)) {
    if (m.index > last) out.push(onText(compiled.text.slice(last, m.index)));
    const i = Number(m[1]);
    out.push(onSlot(compiled.slots[i]!, i));
    last = m.index + m[0].length;
  }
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
            throw new Error("An Effect fragment with literal parameters cannot be inlined");
          // A literal's own placeholders are already in its text.
          for (const p of segment.params ?? []) bind(p);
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
            throw new Error(`An Effect fragment with a ${segment._tag} cannot be inlined`);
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
    (t) => t,
    (slot) =>
      slot._tag === "Param"
        ? dialect.literal(Schema.encodeUnknownSync(slot.encoder)(slot.value))
        : renderFragment(dialect, slot.fragment, (v) => dialect.literal(v), true),
  ).join("");

export class Compiler {
  readonly slots: Array<Slot> = [];
  /** With `inline`, parameters are encoded and rendered as literals (for views). */
  constructor(
    readonly dialect: Dialect,
    readonly inline = false,
  ) {}

  quote(id: string): string {
    return this.dialect.quote(id);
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
          return renderFragment(this.dialect, node.fragment, (v) => this.dialect.literal(v), true);
        this.slots.push(node);
        return marker(this.slots.length - 1);
      case "Raw":
        return node.parts.map((p) => (typeof p === "string" ? p : this.node(p, qualify))).join("");
      case "Identifier":
        return this.quote(node.name);
      case "Subquery":
        return node.render(this);
      case "Variant": {
        const v = node.variants[this.dialect.name];
        if (!v) throw new Error(`This expression is not supported on ${this.dialect.name}`);
        return this.node(v, qualify);
      }
    }
  }

  done(text: string): Compiled {
    const params: Array<unknown> = [];
    const bind = (value: unknown) => {
      params.push(value);
      return this.dialect.placeholder(params.length - 1);
    };
    const partial = { text, slots: this.slots, sql: "", params };
    const sql = splitSlots(
      partial,
      (t) => t,
      (slot) =>
        slot._tag === "Param"
          ? bind(slot.value)
          : renderFragment(this.dialect, slot.fragment, bind, false),
    ).join("");
    return { ...partial, sql };
  }
}
