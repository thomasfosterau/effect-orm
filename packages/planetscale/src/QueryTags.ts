/**
 * Query tags for PlanetScale Insights and Database Traffic Control: a
 * SQLCommenter comment appended to every statement, from effect-orm's
 * builders and from raw `effect/sql` alike.
 *
 *     // Every statement the program runs: /*app='web'*\/
 *     program.pipe(Effect.provide(QueryTags.layer({ app: "web" })))
 *
 *     // Statements inside one handler also get route='export'
 *     handler.pipe(QueryTags.tagged({ route: "export" }))
 *
 * Filter Insights with `tag:route:export`, or budget a tag's traffic with a
 * Traffic Control rule. PlanetScale only accepts keys and values matching
 * `[\w\-./:,]+` (keys up to 65 bytes, values up to 1024), so other
 * characters fail with `InvalidTagError` instead of being dropped silently.
 *
 * Every distinct comment is a distinct statement text, so keep values low
 * in cardinality (PlanetScale collapses a tag with more than 20 values per
 * query pattern), and know that the driver prepares each text separately.
 * `traceparent` adds the statement's span (W3C `traceparent`), linking a
 * query in Insights to its trace; it makes every statement text unique, so
 * it is off by default.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Order from "effect/Order";

export type Tags = Readonly<globalThis.Record<string, string>>;

/** A tag PlanetScale would not accept. */
export class InvalidTagError extends Data.TaggedError("InvalidTagError")<{
  readonly key: string;
  readonly value: string;
  readonly reason: string;
}> {}

const allowed = /^[\w\-./:,]+$/;

/** Why PlanetScale would reject a tag, or `none` when it would accept it. */
export const invalid = (key: string, value: string): Option.Option<string> => {
  if (!allowed.test(key)) return Option.some(`key must match [\\w\\-./:,]+`);
  if (!allowed.test(value)) return Option.some(`value must match [\\w\\-./:,]+`);
  if (new TextEncoder().encode(key).length > 65) return Option.some("key is longer than 65 bytes");
  if (new TextEncoder().encode(value).length > 1024)
    return Option.some("value is longer than 1024 bytes");
  return Option.none();
};

const firstInvalid = (tags: Tags): Option.Option<InvalidTagError> =>
  Array.findFirst(Record.toEntries(tags), ([key, value]) =>
    Option.map(invalid(key, value), (reason) => new InvalidTagError({ key, value, reason })),
  );

/**
 * The SQLCommenter comment for `tags`: keys sorted, keys and values
 * URL-encoded, values in single quotes. Empty for no tags.
 */
export const comment = (tags: Tags): string => {
  const entries = Array.sort(
    Record.toEntries(tags),
    Order.mapInput(Order.String, ([key]: readonly [string, string]) => key),
  );
  if (Array.isReadonlyArrayEmpty(entries)) return "";
  const pairs = entries.map(
    ([key, value]) => `${encodeURIComponent(key)}='${encodeURIComponent(value)}'`,
  );
  return `/*${pairs.join(",")}*/`;
};

/** The tags for statements in the current fiber. */
export const CurrentTags = Context.Reference<Tags>("effect-orm-planetscale/QueryTags", {
  defaultValue: () => ({}),
});

/** Add `tags` to the statements `effect` runs (later tags win on the same key). */
export const tagged =
  (tags: Tags) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | InvalidTagError, R> =>
    Effect.gen(function* () {
      const error = firstInvalid(tags);
      if (Option.isSome(error)) return yield* error.value;
      const current = yield* CurrentTags;
      return yield* Effect.provideService(effect, CurrentTags, { ...current, ...tags });
    });

export interface Options {
  /** Add the statement span's W3C `traceparent`. Off by default. */
  readonly traceparent?: boolean;
}

const hex = (text: string, length: number) => text.length === length && /^[0-9a-f]+$/.test(text);

/**
 * An `effect/sql` statement transformer appending the current tags. It
 * wraps whatever transformer was there before, so it composes.
 */
export const transformer =
  (options: Options = {}, previous?: Statement.Transformer): Statement.Transformer =>
  (self, sql, fiber, span) => {
    const tag = (statement: Statement.Statement<unknown>) => {
      const traced = options.traceparent && hex(span.traceId, 32) && hex(span.spanId, 16);
      const text = comment({
        ...fiber.getRef(CurrentTags),
        ...Record.getSomes({
          traceparent: traced
            ? Option.some(`00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`)
            : Option.none(),
        }),
      });
      return text === "" ? statement : sql`${statement} ${sql.literal(text)}`;
    };
    return previous === undefined
      ? Effect.succeed(tag(self))
      : Effect.map(previous(self, sql, fiber, span), tag);
  };

/**
 * Tag every statement run under this layer with `tags` (plus any added by
 * `tagged`). Throws `InvalidTagError` when the layer is built with a tag
 * PlanetScale would reject.
 */
export const layer = (tags: Tags = {}, options: Options = {}): Layer.Layer<never> => {
  const error = firstInvalid(tags);
  if (Option.isSome(error)) throw error.value;
  return Layer.effectContext(
    Effect.gen(function* () {
      const previous = yield* Statement.CurrentTransformer;

      return Context.make(Statement.CurrentTransformer, transformer(options, previous)).pipe(
        Context.add(CurrentTags, tags),
      );
    }),
  );
};
