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
 * Or typed: the body is a list of statements built with `Query.unbound`,
 * over `NEW` and `OLD` typed from the table (`NEW` for INSERT and UPDATE,
 * `OLD` for UPDATE and DELETE), and `when` is a typed condition:
 *
 *     const q = Query.unbound
 *     const logRenames = Trigger.make("posts_log", {
 *       table: posts,
 *       timing: "AFTER",
 *       event: "UPDATE",
 *       when: ({ NEW, OLD }) => ne(NEW.title, OLD.title),
 *     }, ({ NEW, OLD }) => [
 *       q.insert(postLog).values({ postId: NEW.id, detail: OLD.title }),
 *     ])
 *
 * Declare it in a database next to its table. The migrator creates it after
 * the table (and the tables its body uses), recreates it when its
 * definition changes, and recreates it when the table is rebuilt.
 */
import { Dialect, Expr, Query, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import * as Array from "effect/Array";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Record from "effect/Record";

type Event = "INSERT" | "DELETE" | "UPDATE" | { readonly update: ReadonlyArray<Table.AnyColumn> };

export interface TriggerOptions<T extends Table.AnyTable> {
  readonly table: T;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  readonly event: Event;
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

type EventName<E> = E extends string ? E : "UPDATE";

type Row<T extends Table.AnyTable> = {
  readonly [K in keyof Table.Columns<T>]: Expr.Expr<Table.ColumnType<Table.Columns<T>[K]>>;
};

/** What a typed trigger's `when` and body see: `NEW` and `OLD` where the event has them. */
export type TriggerContext<
  T extends Table.AnyTable,
  E extends Event,
> = ("DELETE" extends EventName<E> ? {} : { readonly NEW: Row<T> }) &
  ("INSERT" extends EventName<E> ? {} : { readonly OLD: Row<T> });

export const StatementTypeId: unique symbol = Symbol.for("effect-orm-sqlite/Trigger/Statement");

/** A statement of a typed trigger body that is not a query, such as `raise`. */
export interface Statement {
  readonly [StatementTypeId]: (dialect: Dialect.Dialect) => string;
}

export type Stmt = Statement | Query.Embeddable;

/**
 * `SELECT RAISE(kind, message) [WHERE condition]`: abort (or ignore) the
 * statement that fired the trigger, when `when` holds.
 */
export const raise = (
  kind: "abort" | "fail" | "rollback" | "ignore",
  message?: string,
  options?: { readonly when?: Expr.Predicate },
): Statement => ({
  [StatementTypeId]: (dialect) => {
    const args =
      kind === "ignore" ? "IGNORE" : `${kind.toUpperCase()}, ${dialect.literal(message ?? "")}`;
    const where = options?.when ? ` WHERE ${render(dialect, options.when.node)}` : "";
    return `SELECT RAISE(${args})${where}`;
  },
});

const render = (dialect: Dialect.Dialect, node: Expr.Node): string =>
  new Dialect.Compiler(dialect, true).node(node);

const row = (table: Table.AnyTable, name: "new" | "old"): globalThis.Record<string, Expr.AnyExpr> =>
  Record.fromEntries(
    Record.values(Table.meta(table).columns).map((col) => [
      col.key,
      Expr.make(Expr.raw(Expr.identifier(name), ".", Expr.identifier(col.name)), col.schema),
    ]),
  );

/** Typed trigger options: `when` is a condition over `NEW` / `OLD`. */
export interface TypedTriggerOptions<T extends Table.AnyTable, E extends Event> {
  readonly table: T;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  readonly event: E;
  readonly when?: (ctx: TriggerContext<T, E>) => Expr.Predicate;
}

/**
 * Declare a trigger: its body as SQL text (`body`), or typed, as a callback
 * returning statements.
 */
export function make<T extends Table.AnyTable, const E extends Event>(
  name: string,
  options: TypedTriggerOptions<T, E>,
  body: (ctx: TriggerContext<T, E>) => ReadonlyArray<Stmt>,
): SchemaObject.SchemaObject;
export function make<T extends Table.AnyTable>(
  name: string,
  options: TriggerOptions<T>,
): SchemaObject.SchemaObject;
export function make(
  name: string,
  options: TriggerOptions<Table.AnyTable> | TypedTriggerOptions<Table.AnyTable, Event>,
  body?: (ctx: {
    readonly NEW: Row<Table.AnyTable>;
    readonly OLD: Row<Table.AnyTable>;
  }) => ReadonlyArray<Stmt>,
): SchemaObject.SchemaObject {
  // SAFETY: `NEW` and `OLD` are rows of the trigger's table, as the body's parameter types them.
  const ctx = { NEW: row(options.table, "new"), OLD: row(options.table, "old") } as any;
  const statements = body?.(ctx);
  const when = Predicate.isFunction(options.when) ? options.when(ctx) : options.when;
  return SchemaObject.make({
    kind: "trigger",
    name,
    snapshot: (snap) => {
      const tableMeta = Table.meta(options.table);
      const event = Predicate.isString(options.event)
        ? options.event
        : `UPDATE OF ${options.event.update.map((anyColumn) => snap.dialect.quote(anyColumn.name)).join(", ")}`;
      const sources = MutableHashSet.empty<string>();
      const rendered = statements
        ? statements.map((statement) => {
            if (StatementTypeId in statement) return statement[StatementTypeId](snap.dialect);
            const embedded = statement[Query.EmbedId]();
            Array.forEach(embedded.sources, (source) => {
              MutableHashSet.add(sources, source);
            });
            return embedded.sql(snap.dialect);
          })
        : (() => {
            // SAFETY: without statements, the options are the untyped ones that carry a `body`.
            const optionsBody = (options as TriggerOptions<Table.AnyTable>).body;
            return Predicate.isString(optionsBody) ? [optionsBody] : optionsBody;
          })();
      const whenSql =
        when === undefined
          ? undefined
          : Predicate.isString(when)
            ? when
            : render(snap.dialect, when.node);
      const definition: TriggerDefinition = {
        table: tableMeta.sqlName,
        timing: options.timing,
        event,
        ...definedKeys({ when: whenSql ? whenSql : undefined }),
        body: rendered,
      };
      MutableHashSet.remove(sources, Table.qualifiedName(options.table));
      return {
        dependsOn: [
          snap.relationKey(Table.qualifiedName(options.table)),
          ...[...sources].map(snap.relationKey),
        ],
        definition,
      };
    },
  });
}
