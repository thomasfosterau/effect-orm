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
 * A typed trigger function (`Function.trigger(name, { table, events }, body)`)
 * is checked against the trigger: same table, and only events it was
 * written for. Or declare both at once, the function taking the trigger's
 * name:
 *
 *     const postsTouch = Trigger.make("posts_touch", { table: posts, timing: "BEFORE", events: ["UPDATE"] },
 *       ({ NEW }) => Plpgsql.block([Plpgsql.assign(NEW.updatedAt, now()), Plpgsql.return(NEW)]))
 *
 * The migrator creates a trigger after its table and function, and
 * recreates it when either is recreated.
 */
import { Dialect, type Expr, SchemaObject, Table } from "@thomasfosterau/effect-orm";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Function from "./Function.ts";
import { defined, definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";

type Event = Function.TriggerEvent;

export interface TriggerOptions<T extends Table.AnyTable, E extends Event = Event> {
  readonly table: T;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  readonly events: ReadonlyArray<E>;
  readonly forEach?: Function.ForEach;
  /** A condition over `NEW` / `OLD`: SQL text. */
  readonly when?: string;
  readonly function: Function.PgFunction;
}

/** Fails to type check when a typed trigger function was written for another table or other events. */
type Compatible<F, T extends Table.AnyTable, E extends Event, FE> =
  F extends Function.TriggerFunction<infer FT, infer FEvents, infer FF>
    ? [Table.Name<T>] extends [Table.Name<FT>]
      ? [E] extends [FEvents]
        ? [FE] extends [FF]
          ? unknown
          : "This trigger function was written for another FOR EACH"
        : "This trigger function was not written for all of these events"
      : "This trigger function was written for another table"
    : unknown;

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

/** Declare a typed trigger function and its trigger together. */
export interface InlineOptions<
  T extends Table.AnyTable,
  E extends Event,
  F extends Function.ForEach,
> extends Omit<Function.TriggerDeclaration<T, E, F>, "namespace"> {
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF";
  /**
   * A condition over `NEW` / `OLD`, typed like the body's context, or SQL
   * text. The trigger only fires when it holds.
   */
  readonly when?: string | ((ctx: Function.TriggerContext<T, E, F>) => Expr.Predicate);
  /** The function's name, if not the trigger's. */
  readonly functionName?: string;
  /** The Postgres schema of the function, if not the default one. */
  readonly functionNamespace?: string;
}

const makeTrigger = (
  name: string,
  options: {
    readonly table: Table.AnyTable;
    readonly timing: string;
    readonly events: ReadonlyArray<string>;
    readonly forEach?: string;
    readonly when?: string | ((dialect: Dialect.Dialect) => string);
    readonly function: Function.PgFunction;
  },
): SchemaObject.SchemaObject =>
  SchemaObject.make({
    kind: "trigger",
    name,
    snapshot: (ctx) => {
      const tableMeta = Table.meta(options.table);
      const fn = SchemaObject.get(options.function);
      const when = Predicate.isFunction(options.when) ? options.when(ctx.dialect) : options.when;
      return {
        dependsOn: [
          ctx.relationKey(Table.qualifiedName(options.table)),
          ctx.keyOf(options.function),
        ],
        definition: {
          table: tableMeta.sqlName,
          ...definedKeys({ tableNamespace: tableMeta.namespace }),
          timing: options.timing,
          events: options.events,
          forEach: options.forEach ?? "ROW",
          ...definedKeys({ when: when ? when : undefined }),
          function: fn.name,
          ...definedKeys({ functionNamespace: fn.namespace }),
        } satisfies TriggerDefinition,
      };
    },
  });

const checkCompatible = (
  name: string,
  table: Table.AnyTable,
  events: ReadonlyArray<string>,
  forEach: string,
  fn: Function.PgFunction,
) => {
  // SAFETY: a trigger function made by `Function.trigger` carries `trigger`; reading it on another
  // is `undefined`.
  const info = (fn as Partial<Function.TriggerFunction<Table.AnyTable, Event, Function.ForEach>>)
    .trigger;
  if (!info) return;
  if (Table.qualifiedName(info.table) !== Table.qualifiedName(table))
    throw new DeclarationError({
      message: `Trigger ${name}: function ${fn.name} was written for table ${Table.qualifiedName(info.table)}`,
    });
  // SAFETY: the function's events are trigger events, which are strings.
  const missing = events.filter((event) => !(info.events as ReadonlyArray<string>).includes(event));
  if (missing.length)
    throw new DeclarationError({
      message: `Trigger ${name}: function ${fn.name} was not written for ${missing.join(", ")}`,
    });
  if (info.forEach !== forEach)
    throw new DeclarationError({
      message: `Trigger ${name}: function ${fn.name} was written for FOR EACH ${info.forEach}`,
    });
};

/**
 * Declare a trigger. With `function`, it runs that trigger function; with a
 * body callback instead, it declares a typed trigger function too (named
 * like the trigger, or `functionName`), which the migrator creates with it.
 */
export function make<
  T extends Table.AnyTable,
  const E extends Event,
  F extends Function.ForEach = "ROW",
>(
  name: string,
  options: InlineOptions<T, E, F>,
  body: (ctx: Function.TriggerContext<T, E, F>) => Function.Body<Function.TriggerResult<T>>,
): SchemaObject.SchemaObject & { readonly function: Function.TriggerFunction<T, E, F> };
export function make<
  T extends Table.AnyTable,
  const E extends Event,
  Fn extends Function.PgFunction,
>(
  name: string,
  options: TriggerOptions<T, E> & { readonly function: Fn & Compatible<Fn, T, E, "ROW"> },
): SchemaObject.SchemaObject;
export function make(
  name: string,
  options: TriggerOptions<Table.AnyTable> | InlineOptions<Table.AnyTable, Event, Function.ForEach>,
  body?: (ctx: Function.AnyTriggerContext) => Function.Body<unknown>,
): SchemaObject.SchemaObject {
  const forEach = options.forEach ?? "ROW";
  if (body === undefined) {
    // SAFETY: without a body, the overloads take the options of a trigger over an existing
    // function.
    const triggerOptions = options as TriggerOptions<Table.AnyTable>;
    checkCompatible(
      name,
      triggerOptions.table,
      triggerOptions.events,
      forEach,
      triggerOptions.function,
    );
    return makeTrigger(name, triggerOptions);
  }
  // SAFETY: with a body, the overloads take inline options.
  const currentOptions = options as InlineOptions<Table.AnyTable, Event, Function.ForEach>;
  const fn = Function.trigger(
    currentOptions.functionName ?? name,
    // SAFETY: the inline options carry the trigger function's declaration.
    {
      ...currentOptions,
      namespace: currentOptions.functionNamespace,
    } as Function.TriggerDeclaration<Table.AnyTable, Event, Function.ForEach>,
    // SAFETY: the body is a function of the trigger context, as the overloads take it.
    body as any,
  );
  const when = currentOptions.when;
  const trigger = makeTrigger(
    name,
    defined<Parameters<typeof makeTrigger>[1]>({
      table: currentOptions.table,
      timing: currentOptions.timing,
      events: currentOptions.events,
      forEach,
      when: Predicate.isFunction(when)
        ? (dialect) =>
            renderWhen(
              dialect,
              when(Function.triggerContext(currentOptions.table, currentOptions.events, forEach))
                .node,
            )
        : when,
      function: fn,
    }),
  );
  return Object.assign(trigger, { function: fn });
}

/** A typed `WHEN` condition. In a trigger's WHEN, `NEW` and `OLD` are upper case by convention. */
const renderWhen = (dialect: Dialect.Dialect, node: Expr.Node): string =>
  new Dialect.Compiler(dialect, true).node(node);
