/**
 * SQLite triggers:
 *
 *     const touchPosts = Trigger.make("posts_touch", {
 *       table: posts,
 *       timing: "AFTER",
 *       event: { update: [posts.title] },
 *       body: `UPDATE posts SET updated_at = unixepoch() * 1000 WHERE id = NEW.id`,
 *     })
 *
 * Declare it in a database next to its table. The migrator creates it after
 * the table, recreates it when its definition changes, and recreates it
 * when the table is rebuilt.
 */
import { SchemaObject, Table } from "@thomasfosterau/effect-orm";

export interface TriggerOptions<T extends Table.AnyTable> {
  readonly table: T;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  readonly event:
    | "INSERT"
    | "DELETE"
    | "UPDATE"
    | { readonly update: ReadonlyArray<Table.AnyColumn> };
  /** A SQL condition over `NEW` / `OLD`. */
  readonly when?: string;
  /** One or more statements. */
  readonly body: string | ReadonlyArray<string>;
}

export interface TriggerDefinition {
  readonly table: string;
  readonly timing: string;
  readonly event: string;
  readonly when?: string;
  readonly body: ReadonlyArray<string>;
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
      const event =
        typeof options.event === "string"
          ? options.event
          : `UPDATE OF ${options.event.update.map((c) => ctx.dialect.quote(c.name)).join(", ")}`;
      const definition: TriggerDefinition = {
        table: m.sqlName,
        timing: options.timing,
        event,
        ...(options.when ? { when: options.when } : {}),
        body: typeof options.body === "string" ? [options.body] : options.body,
      };
      return { dependsOn: [ctx.relationKey(Table.qualifiedName(options.table))], definition };
    },
  });
