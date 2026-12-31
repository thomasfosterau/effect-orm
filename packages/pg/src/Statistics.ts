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
  const metaResult = Table.meta(table);
  return SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "statistics",
      name,
      // Statistics live in their table's schema.
      namespace: metaResult.namespace,
      snapshot: (ctx) => {
        const compiler = new Compiler(Dialect.postgres, true);
        return {
          dependsOn: [ctx.keyOf(table)],
          definition: {
            table: metaResult.sqlName,
            ...definedKeys({ tableNamespace: metaResult.namespace }),
            on: on.map((expr) => {
              const sql = compiler.node(expr.node, false);
              return expr.node._tag === "Column" ? sql : `(${sql})`;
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

const qn = (objectSnapshot: Snapshot.ObjectSnapshot) =>
  Dialect.quoteQualified(
    Dialect.postgres,
    Option.fromUndefinedOr(objectSnapshot.namespace),
    objectSnapshot.name,
  );

/** The migrator's renderer for `statistics` objects. */
export const kinds = {
  statistics: Migration.kind<StatisticsDefinition>({
    create: (options) => {
      const definition = options.definition;
      return [
        `CREATE STATISTICS ${qn(options)}${definition.kinds ? ` (${definition.kinds.join(", ")})` : ""} ON ${definition.on.join(", ")} FROM ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(definition.tableNamespace), definition.table)}`,
        ...(definition.target !== undefined
          ? [`ALTER STATISTICS ${qn(options)} SET STATISTICS ${definition.target}`]
          : []),
      ];
    },
    drop: (options) => [`DROP STATISTICS IF EXISTS ${qn(options)}`],
    replace: (before, after) => {
      const { target: tb, ...firstRest } = before.definition;
      const { target: ta, ...secondRest } = after.definition;
      if (!Equal.equals(secondRest, firstRest)) return Option.none();
      return Option.some(
        tb === ta ? [] : [`ALTER STATISTICS ${qn(after)} SET STATISTICS ${ta ?? -1}`],
      );
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
