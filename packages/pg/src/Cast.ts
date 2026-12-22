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
  const s = source.config.sqlType;
  const t = target.config.sqlType;
  return SchemaObject.make({
    kind: "cast",
    name: `${s} AS ${t}`,
    snapshot: (ctx) => ({
      dependsOn: [
        ...(options.function ? [ctx.keyOf(options.function)] : []),
        ...[...source.config.dependsOn, ...target.config.dependsOn].map(ctx.keyOf),
      ],
      definition: {
        source: s,
        target: t,
        via: options.function
          ? `WITH FUNCTION ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(options.function.namespace), options.function.name)}(${s})`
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
    create: (o) => {
      const d = o.definition;
      return [
        `CREATE CAST (${d.source} AS ${d.target}) ${d.via}${d.context ? ` AS ${d.context}` : ""}`,
      ];
    },
    drop: (o) => {
      const d = o.definition;
      return [`DROP CAST IF EXISTS (${d.source} AS ${d.target})`];
    },
  }),
} satisfies Record<string, Migration.KindRenderer>;
