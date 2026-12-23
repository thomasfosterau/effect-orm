/**
 * Publications (`CREATE PUBLICATION`), for logical replication: the tables
 * whose changes a subscriber (another Postgres, or a change-data-capture
 * tool) receives.
 *
 *     const orders = Publication.make("orders_pub", {
 *       tables: [
 *         Publication.table(orderLines),
 *         Publication.table(customers, { columns: [customers.id, customers.name] }),
 *         Publication.table(orderTotals, { where: (t) => gt(t.total, 0) }),
 *       ],
 *       publish: ["insert", "update", "delete"],
 *     })
 *     const everything = Publication.make("all_pub", { tables: "all" })
 *
 * Column lists and row filters are typed to their table, and need Postgres
 * 15+. Publishing changes needs `wal_level = logical`. The migrator
 * changes the tables and what is published in place (`ALTER PUBLICATION
 * ... SET`).
 */
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import { Dialect, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Migration } from "@thomasfosterau/effect-orm";
import { Compiler } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { type OrNullable } from "@thomasfosterau/effect-orm/Expr";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";

export type Action = "insert" | "update" | "delete" | "truncate";

/** A table a publication publishes, with its columns and row filter. */
export interface PublishedTable {
  readonly table: Table.AnyTable;
  readonly sql: (compiler: Compiler) => string;
}

/** Publish a table: all of it, or `columns` of it, or the rows `where` allows. */
export const table = <T extends Table.AnyTable>(
  t: T,
  options: {
    readonly columns?: ReadonlyArray<Table.Columns<T>[keyof Table.Columns<T>]>;
    readonly where?:
      | Expr<OrNullable<boolean>, Table.Scope<T>>
      | ((table: T) => Expr<OrNullable<boolean>, Table.Scope<T>>);
  } = {},
): PublishedTable => ({
  table: t,
  sql: (c) => {
    const m = Table.meta(t);
    const where = Predicate.isFunction(options.where) ? options.where(t) : options.where;
    const columns: ReadonlyArray<{ readonly name: string }> = options.columns ?? [];
    return `${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(m.namespace), m.sqlName)}${
      Array.isReadonlyArrayNonEmpty(columns)
        ? ` (${columns.map((col) => Dialect.postgres.quote(col.name)).join(", ")})`
        : ""
    }${where ? ` WHERE (${c.node(where.node)})` : ""}`;
  },
});

export interface Options {
  /** The tables, or `"all"` for every table in the database (`FOR ALL TABLES`). */
  readonly tables: ReadonlyArray<PublishedTable | Table.AnyTable> | "all";
  /** What to publish. Defaults to every action. */
  readonly publish?: ReadonlyArray<Action>;
  /** Publish a partitioned table's changes as its own, not its partitions'. */
  readonly viaRoot?: boolean;
}

export interface PublicationDefinition {
  /** Each table as SQL, or `"ALL TABLES"`. */
  readonly tables: ReadonlyArray<string> | "ALL TABLES";
  readonly publish?: ReadonlyArray<Action>;
  readonly viaRoot?: true;
}

export interface Publication extends SchemaObject.SchemaObject {
  readonly name: string;
}

export const make = (name: string, options: Options): Publication =>
  SchemaObject.make(
    {
      kind: "publication",
      name,
      snapshot: (ctx) => {
        const c = new Compiler(Dialect.postgres, true);
        const tables =
          options.tables === "all"
            ? ("all" as const)
            : options.tables.map((t) => (Table.isTable(t) ? table(t) : t));
        return {
          dependsOn: tables === "all" ? [] : tables.map((t) => ctx.keyOf(t.table)),
          definition: {
            tables: tables === "all" ? "ALL TABLES" : tables.map((t) => t.sql(c)),
            ...definedKeys({
              publish: options.publish !== undefined ? [...options.publish] : undefined,
            }),
            ...definedKeys({ viaRoot: options.viaRoot ? (true as const) : undefined }),
          } satisfies PublicationDefinition,
        };
      },
    },
    { name },
  );

const q = Dialect.postgres.quote;

const withClause = (d: PublicationDefinition, reset: boolean): string => {
  const params = [
    ...(d.publish !== undefined || reset
      ? [
          `publish = ${Dialect.postgres.literal((d.publish ?? ["insert", "update", "delete", "truncate"]).join(", "))}`,
        ]
      : []),
    ...(d.viaRoot || reset ? [`publish_via_partition_root = ${d.viaRoot === true}`] : []),
  ];
  return Array.isReadonlyArrayNonEmpty(params) ? ` WITH (${params.join(", ")})` : "";
};

const target = (d: PublicationDefinition) =>
  d.tables === "ALL TABLES"
    ? "FOR ALL TABLES"
    : Array.isReadonlyArrayNonEmpty(d.tables)
      ? `FOR TABLE ${d.tables.join(", ")}`
      : "";

/** The migrator's renderer for `publication` objects. */
export const kinds = {
  publication: Migration.kind<PublicationDefinition>({
    create: (o) => {
      const d = o.definition;
      const t = target(d);
      return [`CREATE PUBLICATION ${q(o.name)}${t ? ` ${t}` : ""}${withClause(d, false)}`];
    },
    drop: (o) => [`DROP PUBLICATION IF EXISTS ${q(o.name)}`],
    replace: (before, after) => {
      const b = before.definition;
      const a = after.definition;
      // FOR ALL TABLES can't be changed in place, nor every table removed.
      if (a.tables === "ALL TABLES" || b.tables === "ALL TABLES") {
        if (a.tables !== b.tables) return Option.none();
      } else if (Array.isReadonlyArrayEmpty(a.tables) && Array.isReadonlyArrayNonEmpty(b.tables))
        return Option.none();
      const out: globalThis.Array<string> = [];
      if (!Equal.equals(a.tables, b.tables)) {
        out.push(
          // SAFETY: a publication's `tables` are the qualified names of the tables it publishes.
          `ALTER PUBLICATION ${q(after.name)} SET TABLE ${(a.tables as ReadonlyArray<string>).join(", ")}`,
        );
      }
      if (!Equal.equals([a.publish, a.viaRoot], [b.publish, b.viaRoot])) {
        out.push(
          `ALTER PUBLICATION ${q(after.name)} SET${withClause(a, true).replace(" WITH", "")}`,
        );
      }
      return Option.some(out);
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
