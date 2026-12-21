/**
 * Postgres schemas (namespaces) other than the default `public`:
 *
 *     const core = PgSchema.make("core")
 *
 *     const nodeKind = core.enum("node_kind", ["block", "inline"])
 *     const nodes = core.table("nodes", {
 *       id: Column.uuid().primaryKey(),
 *       kind: Column.enumOf(nodeKind),
 *     })
 *     const blocks = core.view("blocks", (q) =>
 *       q.select({ id: nodes.id }).from(nodes).where(eq(nodes.kind, "block")),
 *     )
 *
 *     const app = Database.make("app", { nodes, blocks })
 *
 * Every name is qualified in queries and DDL (`"core"."nodes"`), and the
 * migrator creates a schema before anything in it, whether or not the
 * schema itself is declared on the database. Declaring it (`{ core, ... }`)
 * creates it even while it is empty. A schema nothing uses any more is
 * dropped, without `CASCADE`.
 *
 * Indexes and triggers live in their table's schema, so they need no
 * namespace of their own.
 */
import * as PgTable from "./Table.ts";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { SchemaObject, View } from "@thomasfosterau/effect-orm";
import * as Collation from "./Collation.ts";
import * as Function from "./Function.ts";
import * as MaterializedView from "./MaterializedView.ts";
import * as Sequence from "./Sequence.ts";
import * as Type from "./Type.ts";

export interface PgSchema extends SchemaObject.SchemaObject {
  readonly name: string;
  /** `Table.make`, in this schema. */
  readonly table: ReturnType<typeof PgTable.makeIn>;
  /** `View.make`, in this schema. */
  readonly view: ReturnType<typeof View.makeIn>;
  /** `MaterializedView.make`, in this schema. */
  readonly materializedView: MaterializedView.Make;
  /** `Type.enum`, in this schema. */
  readonly enum: <const Values extends ReadonlyArray<string>>(
    name: string,
    values: Values,
  ) => Type.EnumType<Values>;
  /** `Type.domain`, in this schema. */
  readonly domain: <S extends Parameters<typeof Type.domain>[2]>(
    name: string,
    baseType: string,
    schema: S,
    options?: Omit<Type.DomainOptions, "namespace">,
  ) => Type.DomainType<S>;
  /** `Sequence.make`, in this schema. */
  readonly sequence: (
    name: string,
    options?: Omit<Sequence.Options, "namespace">,
  ) => Sequence.Sequence;
  /** `Collation.make`, in this schema. */
  readonly collation: (
    name: string,
    options: Omit<Collation.Options, "namespace">,
  ) => Collation.Collation;
  /** `Function.make`, in this schema. */
  readonly function: (
    name: string,
    options: Omit<Function.FunctionOptions, "namespace">,
  ) => Function.PgFunction;
  /** `Function.trigger`, in this schema. */
  readonly triggerFunction: (
    name: string,
    body: string,
    options?: { readonly dependsOn?: ReadonlyArray<object> },
  ) => Function.PgFunction;
}

export const make = (name: string): PgSchema => {
  if (name === "public") {
    throw new DeclarationError({
      message: `"public" is the default schema: declare its objects with Table.make etc.`,
    });
  }
  return SchemaObject.make<Omit<PgSchema, SchemaObject.TypeId>>(
    { kind: "schema", name, snapshot: () => ({ dependsOn: [], definition: {} }) },
    {
      name,
      table: PgTable.makeIn(name),
      view: View.makeIn(name),
      materializedView: MaterializedView.makeIn(name),
      enum: (enumName, values) => Type.enum(enumName, values, { namespace: name }),
      domain: (domainName, baseType, schema, options) =>
        Type.domain(domainName, baseType, schema, { ...options, namespace: name }),
      sequence: (seqName, options) => Sequence.make(seqName, { ...options, namespace: name }),
      collation: (collationName, options) =>
        Collation.make(collationName, { ...options, namespace: name }),
      function: (fnName, options) => Function.make(fnName, { ...options, namespace: name }),
      triggerFunction: (fnName, body, options) =>
        Function.trigger(fnName, body, { ...options, namespace: name }),
    },
  );
};
