/**
 * Extended statistics (`CREATE STATISTICS`): what the planner learns about
 * columns together, such as how many distinct (a, b) pairs there are or
 * how one column depends on another, so it estimates filters on both well.
 *
 *     const cityZip = Statistics.make("addresses_city_zip", addresses,
 *       [addresses.city, addresses.zip], { kinds: ["ndistinct", "dependencies"] })
 *
 * Keys are the table's columns or expressions over them (Postgres 14+ for
 * expressions). `ANALYZE` fills them in. The migrator changes the target
 * in place (`ALTER STATISTICS ... SET STATISTICS`) and recreates them for
 * anything else.
 */
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { Dialect, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { Migration, type Snapshot } from "@thomasfosterau/effect-orm";
import { Compiler } from "@thomasfosterau/effect-orm/Dialect";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { defined, definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

/** What to collect: distinct counts, functional dependencies, most common values. */
export type Kind = "ndistinct" | "dependencies" | "mcv";

export interface Options {
  /** Defaults to every kind. */
  readonly kinds?: ReadonlyArray<Kind>;
  /** How much to sample (`SET STATISTICS`), from 0; -1 for the default. */
  readonly target?: number;
}

export interface StatisticsDefinition {
  readonly table: string;
  readonly tableNamespace?: string;
  /** Each key as SQL: a column, or an expression in parentheses. */
  readonly on: ReadonlyArray<string>;
  readonly kinds?: ReadonlyArray<Kind>;
  readonly target?: number;
}

export interface Statistics<T extends Table.AnyTable = Table.AnyTable>
  extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly table: T;
}

export const make = <T extends Table.AnyTable>(
  name: string,
  table: T,
  on: ReadonlyArray<Expr<unknown, Table.Scope<T>>>,
  options: Options = {},
): Statistics<T> => {
  if (Array.isReadonlyArrayEmpty(on))
    throw new DeclarationError({ message: `Statistics ${name}: no keys` });
  const m = Table.meta(table);
  return SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "statistics",
      name,
      // Statistics live in their table's schema.
      namespace: m.namespace,
      snapshot: (ctx) => {
        const c = new Compiler(Dialect.postgres, true);
        return {
          dependsOn: [ctx.keyOf(table)],
          definition: {
            table: m.sqlName,
            ...definedKeys({ tableNamespace: m.namespace }),
            on: on.map((e) => {
              const sql = c.node(e.node, false);
              return e.node._tag === "Column" ? sql : `(${sql})`;
            }),
            ...definedKeys({
              kinds:
                options.kinds !== undefined ? Array.sort(options.kinds, Order.String) : undefined,
            }),
            ...definedKeys({ target: options.target }),
          } satisfies StatisticsDefinition,
        };
      },
    }),
    { name, table },
  );
};

const qn = (o: Snapshot.ObjectSnapshot) =>
  Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(o.namespace), o.name);

/** The migrator's renderer for `statistics` objects. */
export const kinds = {
  statistics: Migration.kind<StatisticsDefinition>({
    create: (o) => {
      const d = o.definition;
      return [
        `CREATE STATISTICS ${qn(o)}${d.kinds ? ` (${d.kinds.join(", ")})` : ""} ON ${d.on.join(", ")} FROM ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(d.tableNamespace), d.table)}`,
        ...(d.target !== undefined ? [`ALTER STATISTICS ${qn(o)} SET STATISTICS ${d.target}`] : []),
      ];
    },
    drop: (o) => [`DROP STATISTICS IF EXISTS ${qn(o)}`],
    replace: (before, after) => {
      const { target: tb, ...b } = before.definition;
      const { target: ta, ...a } = after.definition;
      if (!Equal.equals(a, b)) return Option.none();
      return Option.some(
        tb === ta ? [] : [`ALTER STATISTICS ${qn(after)} SET STATISTICS ${ta ?? -1}`],
      );
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
