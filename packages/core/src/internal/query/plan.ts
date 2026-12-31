/**
 * Selection plans (aliasing, row reshaping and decoding, cached per selection
 * build) and the rendering helpers every statement shares.
 */
import type * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type { MutableRow } from "../row.ts";
import { DeclarationError } from "../../DeclarationError.ts";
import * as Record from "effect/Record";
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
  readonly fieldSchemas: globalThis.Record<string, AnyCodec>;
  readonly prepare: (rows: ReadonlyArray<MutableRow>) => ReadonlyArray<unknown>;
  readonly schema: AnyCodec;
  /** `prepare`, then decode with `schema`. */
  readonly decode: (
    rows: ReadonlyArray<MutableRow>,
    sql: string,
  ) => Effect.Effect<ReadonlyArray<unknown>, DecodeError>;
}

/** A nested object of fields (not an expression, and not a table). */
export const isNested = (field: SelectionField): field is NestedSelection => {
  if (Table.isTable(field) || isExpr(field)) return false;
  const prototype: unknown = Object.getPrototypeOf(field);
  // A class's instance is not a selection; a literal or a module namespace is.
  if (prototype !== null && prototype !== Object.prototype)
    throw new DeclarationError({
      message:
        "A selection's fields are effect-orm expressions, tables and plain objects of them; one is something else",
    });
  return true;
};

/** Only expressions: no whole tables and no nested objects. */
export const isFlatSelection = (selection: Selection): boolean =>
  Record.values(selection).every((value) => !Table.isTable(value) && !isNested(value));

/**
 * Plans with the default aliases, by selection build: a trie walked by each
 * field's key and value (a table, an expression, or a nested selection's
 * bounds), then by the outer-joined tables. A query built again for each run
 * gets the same plan, and so the same compiled decoder. Tables and
 * expressions are immutable, and the walk reads the selection as it is now,
 * so a reused plan is the one `buildPlan` would make.
 */
export interface PlanNode {
  readonly next: MutableHashMap.MutableHashMap<string, WeakMap<object, PlanNode>>;
  plans?: MutableHashMap.MutableHashMap<string, Plan>;
}

export const plans: PlanNode = { next: MutableHashMap.empty() };
export const nestedStart = {};
export const nestedEnd = {};

export const planNode = (selection: Selection): PlanNode => {
  let node = plans;
  const step = (key: string, value: WeakKey) => {
    const found = MutableHashMap.get(node.next, key);
    const byValue = Option.isSome(found) ? found.value : new WeakMap<object, PlanNode>();
    if (Option.isNone(found)) MutableHashMap.set(node.next, key, byValue);
    let next = byValue.get(value);
    if (next === undefined) byValue.set(value, (next = { next: MutableHashMap.empty() }));
    node = next;
  };
  const walk = (sel: Selection) => {
    Array.forEach(Record.toEntries(sel), ([key, field]) => {
      if (isNested(field)) {
        step(key, nestedStart);
        walk(field);
        step(key, nestedEnd);
      } else step(key, field);
    });
  };
  walk(selection);
  return node;
};

export const planSelection = (
  selection: Selection,
  nullable: MutableHashSet.MutableHashSet<string>,
  /**
   * Column aliases by selection path (`[key]`, or `[key, column]` for a
   * table). Without it, aliases are `c0`, `c1`...: short and collision free.
   */
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  if (aliasFor !== undefined) return buildPlan(selection, nullable, aliasFor);
  const node = planNode(selection);
  const key =
    MutableHashSet.size(nullable) === 0 ? "" : Array.sort(nullable, Order.String).join("\0");
  const cached = node.plans === undefined ? Option.none() : MutableHashMap.get(node.plans, key);
  if (Option.isSome(cached)) return cached.value;
  const plan = buildPlan(selection, nullable);
  MutableHashMap.set((node.plans ??= MutableHashMap.empty()), key, plan);
  return plan;
};

/** One planned level of a selection: its row builder and schema fields. */
interface Level {
  readonly build: (raw: MutableRow) => MutableRow;
  readonly schema: globalThis.Record<string, AnyCodec>;
}

export const buildPlan = (
  selection: Selection,
  nullable: MutableHashSet.MutableHashSet<string>,
  aliasFor?: (path: ReadonlyArray<string>) => string,
): Plan => {
  const fields: globalThis.Array<{ alias: string; node: Node }> = [];
  const nextAlias = () => `c${fields.length}`;

  /** Plans one level: its row builder, schema fields, and the aliases it reads. */
  const level = (sel: Selection, path: ReadonlyArray<string>): Level => {
    const builders: globalThis.Array<(raw: MutableRow, out: MutableRow) => void> = [];
    const schemaFields: globalThis.Record<string, AnyCodec> = {};
    Array.forEach(Record.toEntries(sel), ([key, field]) => {
      if (Table.isTable(field)) {
        const tableMeta = Table.meta(field);
        const cols = Record.values(tableMeta.columns).map((value) => {
          const alias = aliasFor ? aliasFor([...path, key, value.key]) : nextAlias();
          fields.push({ alias, node: value.selectNode ?? value.node });
          return { key: value.key, alias };
        });
        const isNullable = MutableHashSet.has(nullable, tableMeta.name);
        builders.push((raw, out) => {
          if (isNullable && cols.every((col) => raw[col.alias] === null)) {
            out[key] = null;
            return;
          }
          const obj: MutableRow = {};
          Array.forEach(cols, (col) => {
            obj[col.key] = raw[col.alias];
          });
          out[key] = obj;
        });
        const struct = Table.selectSchema(field);
        schemaFields[key] = isNullable ? nullableCodec(struct) : struct;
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
          field.propagatesNull &&
          [...tablesOf(field.node)].some((text) => MutableHashSet.has(nullable, text));
        schemaFields[key] = isNullable ? nullableCodec(field.schema) : field.schema;
      }
    });
    return {
      build: (raw) => {
        const out: MutableRow = {};
        Array.forEach(builders, (build) => {
          build(raw, out);
        });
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

export const renderFields = (compiler: Compiler, plan: Plan, qualify: boolean) =>
  plan.fields
    .map((field) => `${compiler.node(field.node, qualify)} AS ${compiler.quote(field.alias)}`)
    .join(", ");

/** The table's real, namespace-qualified name, for INSERT / UPDATE / DELETE. */
export const quoteTable = (compiler: Compiler, table: Table.AnyTable) => {
  const tableMeta = Table.meta(table);
  return quoteQualified(
    compiler.dialect,
    Option.fromUndefinedOr(tableMeta.namespace),
    tableMeta.sqlName,
  );
};

export const renderTable = (compiler: Compiler, table: Table.AnyTable) => {
  const tableMeta = Table.meta(table);
  if (compiler.ctes.has(table)) return compiler.quote(tableMeta.name);
  if (tableMeta.source) return compiler.node(tableMeta.source);
  const real = quoteQualified(
    compiler.dialect,
    Option.fromUndefinedOr(tableMeta.namespace),
    tableMeta.sqlName,
  );
  return tableMeta.sqlName === tableMeta.name
    ? real
    : `${real} AS ${compiler.quote(tableMeta.name)}`;
};

export const andAll = (compiler: Compiler, nodes: ReadonlyArray<Node>, qualify = true) =>
  nodes
    .map((node) =>
      nodes.length > 1 ? `(${compiler.node(node, qualify)})` : compiler.node(node, qualify),
    )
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

export const postgresOnly = (compiler: Compiler, what: string) => {
  if (compiler.dialect.name !== "postgres")
    throw new DeclarationError({
      message: `${what} are not supported on ${compiler.dialect.name}`,
    });
};
