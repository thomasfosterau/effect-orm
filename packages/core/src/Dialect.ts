/**
 * SQL rendering. A dialect decides identifier quoting and placeholder syntax;
 * the compiler walks expression nodes and collects parameters (still
 * unencoded: encoding is effectful and happens at execution time).
 */
import type { Node, ParamNode } from "./Expr.ts";

export interface Dialect {
  readonly name: string;
  readonly quote: (identifier: string) => string;
  readonly placeholder: (index: number) => string;
}

const doubleQuote = (id: string) => `"${id.replace(/"/g, '""')}"`;

export const sqlite: Dialect = { name: "sqlite", quote: doubleQuote, placeholder: () => "?" };
export const postgres: Dialect = {
  name: "postgres",
  quote: doubleQuote,
  placeholder: (i) => `$${i + 1}`,
};

export interface Compiled {
  readonly sql: string;
  readonly params: ReadonlyArray<ParamNode>;
}

export class Compiler {
  readonly params: Array<ParamNode> = [];
  constructor(readonly dialect: Dialect) {}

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
        this.params.push(node);
        return this.dialect.placeholder(this.params.length - 1);
      case "Raw":
        return node.parts.map((p) => (typeof p === "string" ? p : this.node(p, qualify))).join("");
    }
  }

  done(sql: string): Compiled {
    return { sql, params: this.params };
  }
}
