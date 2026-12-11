/**
 * Postgres triggers, which run a trigger function:
 *
 *     const postsTouch = Trigger.make("posts_touch", {
 *       table: posts,
 *       timing: "BEFORE",
 *       events: ["UPDATE"],
 *       function: touch,
 *     })
 *
 * The migrator creates a trigger after its table and function, and
 * recreates it when either is recreated.
 */
import { SchemaObject, Table } from "@thomasfosterau/effect-orm";
import type { PgFunction } from "./Function.ts";

export interface TriggerOptions<T extends Table.AnyTable> {
  readonly table: T;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  readonly events: ReadonlyArray<"INSERT" | "UPDATE" | "DELETE" | "TRUNCATE">;
  readonly forEach?: "ROW" | "STATEMENT";
  /** A condition over `NEW` / `OLD`. */
  readonly when?: string;
  readonly function: PgFunction;
}

export interface TriggerDefinition {
  readonly table: string;
  readonly tableNamespace?: string;
  readonly timing: string;
  readonly events: ReadonlyArray<string>;
  readonly forEach: string;
  readonly when?: string;
  readonly function: string;
  readonly functionNamespace?: string;
}

export const make = <T extends Table.AnyTable>(
  name: string,
  options: TriggerOptions<T>,
): SchemaObject.SchemaObject =>
  SchemaObject.make({
    kind: "trigger",
    name,
    snapshot: (ctx) => {
      const m = Table.meta(options.table);
      const fn = SchemaObject.get(options.function);
      return {
        dependsOn: [
          ctx.relationKey(Table.qualifiedName(options.table)),
          ctx.keyOf(options.function),
        ],
        definition: {
          table: m.sqlName,
          ...(m.namespace !== undefined ? { tableNamespace: m.namespace } : {}),
          timing: options.timing,
          events: options.events,
          forEach: options.forEach ?? "ROW",
          ...(options.when ? { when: options.when } : {}),
          function: options.function.name,
          ...(fn.namespace !== undefined ? { functionNamespace: fn.namespace } : {}),
        } satisfies TriggerDefinition,
      };
    },
  });
