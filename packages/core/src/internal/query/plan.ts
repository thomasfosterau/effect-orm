/**
 * Selection plans (aliasing, row reshaping and decoding, cached per selection
 * build) and the rendering helpers every statement shares.
 */
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { MutableRow } from "../row.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import { type DecodeError, decodeRows } from "../../Connection.ts";
import { type Compiled, type Compiler, quoteQualified } from "../../Dialect.ts";
import {
  type AnyCodec,
  isExpr,
  nullable as nullableCodec,
  type Node,
  tablesOf,
} from "../../Expr.ts";
import * as Table from "../../Table.ts";
import type { NestedSelection, Selection, SelectionField } from "./selection.ts";

export interface Plan {
  readonly fields: ReadonlyArray<{ readonly alias: string; readonly node: Node }>;
  readonly fieldSchemas: Record<string, AnyCodec>;
  readonly prepare: (rows: ReadonlyArray<MutableRow>) => ReadonlyArray<unknown>;
  readonly schema: AnyCodec;
  /** `prepare`, then decode with `schema`. */
  readonly decode: (
    rows: ReadonlyArray<MutableRow>,
    sql: string,
  ) => Effect.Effect<ReadonlyArray<unknown>, DecodeError>;
}

/** A nested object of fields (not an expression, and not a table). */
export const isNested = (field: SelectionField): field is NestedSelection =>
  !Table.isTable(field) && !isExpr(field);

/** Only expressions: no whole tables and no nested objects. */
export const isFlatSelection = (selection: Selection): boolean =>
  R.values(selection).every((f) => !Table.isTable(f) && !isNested(f));

/**
 * Plans with the default aliases, by selection build: a trie walked by each
 * field's key and value (a table, an expression, or a nested selection's
 * bounds), then by the outer-joined tables. A query built again for each run
 * gets the same plan, and so the same compiled decoder. Tables and
 * expressions are immutable, and the walk reads the selection as it is now,
 * so a reused plan is the one `buildPlan` would make.
 */
export interface PlanNode {
  readonly next: Map<string, WeakMap<object, PlanNode>>;
  plans?: Map<string, Plan>;
}

export const plans: PlanNode = { next: new Map() };
export const nestedStart = {};
export const nestedEnd = {};

export const planNode = (selection: Selection): PlanNode => {
  let node = plans;
  const step = (key: string, value: WeakKey) => {
    let byValue = node.next.get(key);
    if (byValue === undefined) node.next.set(key, (byValue = new WeakMap()));
    let next = byValue.get(value);
    if (next === undefined) byValue.set(value, (next = { next: new Map() }));
    node = next;
  };
  const walk = (sel: Selection) => {
    for (const [key, field] of R.toEntries(sel)) {
      if (isNested(field)) {
        step(key, nestedStart);
        walk(field);
        step(key, nestedEnd);
      } else step(key, field);
    }
  };
  walk(selection);
  return node;
};

export const planSelection = (
  selection: Selection,
  nullable: ReadonlySet<string>,
  /**
   * Column aliases by selection path (`[key]`, or `[key, column]` for a
   * table). Without it, aliases are `c0`, `c1`...: short and collision free.
   */
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  if (aliasFor !== undefined) return buildPlan(selection, nullable, aliasFor);
  const node = planNode(selection);
  const key = nullable.size === 0 ? "" : [...nullable].sort().join("\0");
  let plan = node.plans?.get(key);
  if (plan === undefined) {
    plan = buildPlan(selection, nullable);
    (node.plans ??= new Map()).set(key, plan);
  }
  return plan;
};

/** One planned level of a selection: its row builder and schema fields. */
interface Level {
  readonly build: (raw: MutableRow) => MutableRow;
  readonly schema: Record<string, AnyCodec>;
}

export const buildPlan = (
  selection: Selection,
  nullable: ReadonlySet<string>,
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  const fields: Array<{ alias: string; node: Node }> = [];
  const nextAlias = () => `c${fields.length}`;

  /** Plans one level: its row builder, schema fields, and the aliases it reads. */
  const level = (sel: Selection, path: ReadonlyArray<string>): Level => {
    const builders: Array<(raw: MutableRow, out: MutableRow) => void> = [];
    const schemaFields: Record<string, AnyCodec> = {};
    for (const [key, field] of R.toEntries(sel)) {
      if (Table.isTable(field)) {
        const m = Table.meta(field);
        const cols = R.values(m.columns).map((c) => {
          const alias = aliasFor ? aliasFor([...path, key, c.key]) : nextAlias();
          fields.push({ alias, node: c.selectNode ?? c.node });
          return { key: c.key, alias };
        });
        const isNullable = nullable.has(m.name);
        builders.push((raw, out) => {
          if (isNullable && cols.every((c) => raw[c.alias] === null)) {
            out[key] = null;
            return;
          }
          const obj: MutableRow = {};
          for (const c of cols) obj[c.key] = raw[c.alias];
          out[key] = obj;
        });
        const s = Table.selectSchema(field);
        schemaFields[key] = isNullable ? nullableCodec(s) : s;
      } else if (isNested(field)) {
        // Always an object: its fields are nullable as they would be at the top.
        const inner = level(field, [...path, key]);
        builders.push((raw, out) => {
          out[key] = inner.build(raw);
        });
        schemaFields[key] = Schema.Struct(inner.schema);
      } else {
        const alias = aliasFor ? aliasFor([...path, key]) : nextAlias();
        fields.push({ alias, node: field.selectNode ?? field.node });
        builders.push((raw, out) => {
          out[key] = raw[alias];
        });
        const isNullable =
          field.propagatesNull && [...tablesOf(field.node)].some((t) => nullable.has(t));
        schemaFields[key] = isNullable ? nullableCodec(field.schema) : field.schema;
      }
    }
    return {
      build: (raw) => {
        const out: MutableRow = {};
        for (const build of builders) build(raw, out);
        return out;
      },
      schema: schemaFields,
    };
  };

  const top = level(selection, []);
  const schema: AnyCodec = Schema.Struct(top.schema);
  const prepare = (rows: ReadonlyArray<MutableRow>) => rows.map(top.build);
  let decode = Option.none<Plan["decode"]>();
  return {
    fields,
    fieldSchemas: top.schema,
    schema,
    prepare,
    get decode() {
      return Option.getOrElse(decode, () => {
        const made = decodeRows(prepare, schema);
        decode = Option.some(made);
        return made;
      });
    },
  };
};

export const renderFields = (c: Compiler, plan: Plan, qualify: boolean) =>
  plan.fields.map((f) => `${c.node(f.node, qualify)} AS ${c.quote(f.alias)}`).join(", ");

/** The table's real, namespace-qualified name, for INSERT / UPDATE / DELETE. */
export const quoteTable = (c: Compiler, table: Table.AnyTable) => {
  const m = Table.meta(table);
  return quoteQualified(c.dialect, Option.fromUndefinedOr(m.namespace), m.sqlName);
};

export const renderTable = (c: Compiler, table: Table.AnyTable) => {
  const m = Table.meta(table);
  if (c.ctes.has(table)) return c.quote(m.name);
  if (m.source) return c.node(m.source);
  const real = quoteQualified(c.dialect, Option.fromUndefinedOr(m.namespace), m.sqlName);
  return m.sqlName === m.name ? real : `${real} AS ${c.quote(m.name)}`;
};

export const andAll = (c: Compiler, nodes: ReadonlyArray<Node>, qualify = true) =>
  nodes
    .map((n) => (nodes.length > 1 ? `(${c.node(n, qualify)})` : c.node(n, qualify)))
    .join(" AND ");

/** Parameters as plain values, for `toSQL()`. */
export interface SqlPreview {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
}

export const preview = (compiled: Compiled): SqlPreview => ({
  sql: compiled.sql,
  params: compiled.params,
});

export const postgresOnly = (c: Compiler, what: string) => {
  if (c.dialect.name !== "postgres")
    throw new DeclarationError({ message: `${what} are not supported on ${c.dialect.name}` });
};
