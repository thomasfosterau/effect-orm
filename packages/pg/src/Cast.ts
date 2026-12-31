/**
 * User-defined casts (`CREATE CAST`): how one type converts to another,
 * for `CAST(x AS type)` (see core `cast`) and, if `implicit` or
 * `assignment`, without one.
 *
 *     const toCents = Function.make("money_to_cents", {
 *       args: { m: Column.money() }, returns: Column.bigint(), volatility: "immutable",
 *     }, ({ m }) => Function.sql(sql`(${m}::numeric * 100)::bigint`.as(Schema.BigInt)))
 *
 *     const cents = Cast.make(Column.money(), Column.bigint(), { function: toCents })
 *
 * Without `function`, `inout: true` converts through text, and neither
 * casts the binary representation as it is. A changed cast is recreated.
 */
import { Dialect, SchemaObject } from "@thomasfosterau/effect-orm";
import * as Option from "effect/Option";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import { Migration } from "@thomasfosterau/effect-orm";
import type { AnyBuilder, PgFunction } from "./Function.ts";

export interface Options {
  /** The function converting the value (`WITH FUNCTION`). */
  readonly function?: PgFunction;
  /** `WITH INOUT`: through the types' text forms. */
  readonly inout?: boolean;
  /** `AS IMPLICIT` or `AS ASSIGNMENT`; left out, the cast must be explicit. */
  readonly context?: "implicit" | "assignment";
}

export interface CastDefinition {
  readonly source: string;
  readonly target: string;
  /** `WITH FUNCTION f(source)`, `WITH INOUT` or `WITHOUT FUNCTION`. */
  readonly via: string;
  readonly context?: "IMPLICIT" | "ASSIGNMENT";
}

export interface Cast extends SchemaObject.SchemaObject {}

export const make = (source: AnyBuilder, target: AnyBuilder, options: Options = {}): Cast => {
  const firstSqlType = source.config.sqlType;
  const secondSqlType = target.config.sqlType;
  return SchemaObject.make({
    kind: "cast",
    name: `${firstSqlType} AS ${secondSqlType}`,
    snapshot: (ctx) => ({
      dependsOn: [
        ...(options.function ? [ctx.keyOf(options.function)] : []),
        ...[...source.config.dependsOn, ...target.config.dependsOn].map(ctx.keyOf),
      ],
      definition: {
        source: firstSqlType,
        target: secondSqlType,
        via: options.function
          ? `WITH FUNCTION ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(options.function.namespace), options.function.name)}(${firstSqlType})`
          : options.inout
            ? "WITH INOUT"
            : "WITHOUT FUNCTION",
        ...definedKeys({
          // SAFETY: `context` is "implicit" or "assignment", whose upper case is listed.
          context: options.context
            ? (options.context.toUpperCase() as "IMPLICIT" | "ASSIGNMENT")
            : undefined,
        }),
      } satisfies CastDefinition,
    }),
  });
};

/** The migrator's renderer for `cast` objects. */
export const kinds = {
  cast: Migration.kind<CastDefinition>({
    create: (options) => {
      const definition = options.definition;
      return [
        `CREATE CAST (${definition.source} AS ${definition.target}) ${definition.via}${definition.context ? ` AS ${definition.context}` : ""}`,
      ];
    },
    drop: (options) => {
      const definition = options.definition;
      return [`DROP CAST IF EXISTS (${definition.source} AS ${definition.target})`];
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
