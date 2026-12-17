/**
 * Event triggers (`CREATE EVENT TRIGGER`): a function run on DDL, such as
 * logging or refusing schema changes. The function returns
 * `event_trigger`; creating one needs a superuser.
 *
 *     const noDrops = Function.make("no_drops", {
 *       returns: "event_trigger",
 *       body: `BEGIN RAISE EXCEPTION 'drops are not allowed'; END`,
 *     })
 *     const guard = EventTrigger.make("guard_drops", {
 *       on: "sql_drop",
 *       execute: noDrops,
 *     })
 *
 * The migrator recreates an event trigger that changes, and enables or
 * disables it in place.
 */
import { Dialect, SchemaObject } from "@thomasfosterau/effect-orm";
import type { Migration, Snapshot } from "@thomasfosterau/effect-orm";
import type { PgFunction } from "./Function.ts";
import * as Arr from "effect/Array";

/** The DDL events an event trigger fires on. */
export type Event =
  | "ddl_command_start"
  | "ddl_command_end"
  | "sql_drop"
  | "table_rewrite"
  | "login";

export interface Options {
  readonly on: Event;
  /** The function to run: one returning `event_trigger`. */
  readonly execute: PgFunction;
  /** Only for these command tags, e.g. `["CREATE TABLE", "DROP TABLE"]`. */
  readonly tags?: ReadonlyArray<string>;
  /** `false` creates it disabled. */
  readonly enabled?: boolean;
}

export interface EventTriggerDefinition {
  readonly on: Event;
  readonly function: string;
  readonly tags?: ReadonlyArray<string>;
  readonly enabled: boolean;
}

export interface EventTrigger extends SchemaObject.SchemaObject {
  readonly name: string;
}

export const make = (name: string, options: Options): EventTrigger =>
  SchemaObject.make(
    {
      kind: "eventTrigger",
      name,
      snapshot: (ctx) => ({
        dependsOn: [ctx.keyOf(options.execute)],
        definition: {
          on: options.on,
          function: Dialect.quoteQualified(
            Dialect.postgres,
            options.execute.namespace,
            options.execute.name,
          ),
          ...(options.tags !== undefined && Arr.isReadonlyArrayNonEmpty(options.tags)
            ? { tags: [...options.tags] }
            : {}),
          enabled: options.enabled !== false,
        } satisfies EventTriggerDefinition,
      }),
    },
    { name },
  );

const q = Dialect.postgres.quote;

/** The migrator's renderer for `eventTrigger` objects. */
export const kinds: Record<string, Migration.KindRenderer> = {
  eventTrigger: {
    create: (o: Snapshot.ObjectSnapshot) => {
      const d = o.definition as EventTriggerDefinition;
      return [
        `CREATE EVENT TRIGGER ${q(o.name)} ON ${d.on}${
          d.tags ? ` WHEN TAG IN (${d.tags.map(Dialect.postgres.literal).join(", ")})` : ""
        } EXECUTE FUNCTION ${d.function}()`,
        ...(d.enabled ? [] : [`ALTER EVENT TRIGGER ${q(o.name)} DISABLE`]),
      ];
    },
    drop: (o: Snapshot.ObjectSnapshot) => [`DROP EVENT TRIGGER IF EXISTS ${q(o.name)}`],
    replace: (before, after) => {
      const { enabled: eb, ...b } = before.definition as EventTriggerDefinition;
      const { enabled: ea, ...a } = after.definition as EventTriggerDefinition;
      if (JSON.stringify(a) !== JSON.stringify(b)) return undefined;
      return eb === ea ? [] : [`ALTER EVENT TRIGGER ${q(after.name)} ${ea ? "ENABLE" : "DISABLE"}`];
    },
  },
};
