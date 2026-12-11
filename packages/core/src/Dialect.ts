/**
 * SQL rendering. A dialect decides identifier quoting and placeholder syntax;
 * the compiler walks expression nodes and collects parameters (still
 * unencoded: encoding is effectful and happens at execution time).
 */
import * as Schema from "effect/Schema";
import type { Node, ParamNode } from "./Expr.ts";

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
}

const doubleQuote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const quoteString = (text: string) => `'${text.replace(/'/g, "''")}'`;

const literalWith =
  (bool: (b: boolean) => string) =>
  (value: unknown): string => {
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    if (typeof value === "boolean") return bool(value);
    if (value instanceof Date) return quoteString(value.toISOString());
    return quoteString(typeof value === "string" ? value : JSON.stringify(value));
  };

export const sqlite: Dialect = {
  name: "sqlite",
  quote: doubleQuote,
  placeholder: () => "?",
  literal: literalWith((b) => (b ? "1" : "0")),
  noLimit: "-1",
  defaultInValues: false,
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

const pgLiteral = literalWith((b) => (b ? "TRUE" : "FALSE"));

export const postgres: Dialect = {
  name: "postgres",
  quote: doubleQuote,
  placeholder: (i) => `$${i + 1}`,
  literal: (value) => (Array.isArray(value) ? quoteString(pgArrayText(value)) : pgLiteral(value)),
  noLimit: "ALL",
  defaultInValues: true,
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

export interface Compiled {
  readonly sql: string;
  readonly params: ReadonlyArray<ParamNode>;
}

export class Compiler {
  readonly params: Array<ParamNode> = [];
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
        this.params.push(node);
        return this.dialect.placeholder(this.params.length - 1);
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

  done(sql: string): Compiled {
    return { sql, params: this.params };
  }
}
