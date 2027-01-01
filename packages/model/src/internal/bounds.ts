import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { members } from "./members.ts";

/**
 * The numeric range a schema's checks allow, in JSON Schema's vocabulary. At
 * most one bound per side: the strictest the checks state.
 */
export interface NumericBounds {
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
}

interface Bound {
  readonly value: number;
  readonly exclusive: boolean;
}

/** One check's JSON Schema fragment. `Schema.isInt()` states the safe-integer range, which is its type and not a bound. */
const fragment = (check: SchemaAST.Check<never>): Option.Option<object> => {
  const { representation, toJsonSchema } = check.annotations ?? {};
  if (toJsonSchema === undefined) return Option.none();
  if (Predicate.hasProperty(representation, "id") && representation.id === "effect/schema/isInt")
    return Option.none();
  // A check that needs its schema's context throws without it, and is no numeric bound.
  const output = Result.try(() => toJsonSchema({ type: undefined, schemas: [] }));
  return Option.filter(Result.getSuccess(output), Predicate.isObject);
};

const flatten = (check: SchemaAST.Check<never>): ReadonlyArray<SchemaAST.Check<never>> =>
  Predicate.isTagged(check, "FilterGroup")
    ? [check, ...Array.flatMap(check.checks, flatten)]
    : [check];

const boundsOn = (
  fragments: ReadonlyArray<object>,
  key: keyof NumericBounds,
  exclusive: boolean,
): ReadonlyArray<Bound> =>
  Array.flatMap(fragments, (current) =>
    Predicate.hasProperty(current, key) &&
    Predicate.isNumber(current[key]) &&
    Number.isFinite(current[key])
      ? [{ value: current[key], exclusive }]
      : [],
  );

const byValue = Order.mapInput(Order.Number, (bound: Bound) => bound.value);
const byExclusive = Order.mapInput(Order.Boolean, (bound: Bound) => bound.exclusive);

/** The last bound in `order`; of two equal values, the exclusive one. */
const strictest = (bounds: ReadonlyArray<Bound>, order: Order.Order<Bound>): Option.Option<Bound> =>
  Array.last(Array.sort(bounds, Order.combine(order, byExclusive)));

/** See `Annotation.numericBounds`. */
export const numericBounds = (schema: Schema.Constraint): Option.Option<NumericBounds> => {
  const nodes = [schema.ast, ...members(schema.ast)];
  const fragments = Array.getSomes(
    Array.map(
      Array.flatMap(nodes, (ast) => Array.flatMap(ast.checks ?? [], flatten)),
      fragment,
    ),
  );
  const lower = strictest(
    [...boundsOn(fragments, "minimum", false), ...boundsOn(fragments, "exclusiveMinimum", true)],
    byValue,
  );
  const upper = strictest(
    [...boundsOn(fragments, "maximum", false), ...boundsOn(fragments, "exclusiveMaximum", true)],
    Order.flip(byValue),
  );
  const bounds = {
    ...Option.match(lower, {
      onNone: () => ({}),
      onSome: ({ value, exclusive }) =>
        exclusive ? { exclusiveMinimum: value } : { minimum: value },
    }),
    ...Option.match(upper, {
      onNone: () => ({}),
      onSome: ({ value, exclusive }) =>
        exclusive ? { exclusiveMaximum: value } : { maximum: value },
    }),
  };
  return Option.isNone(lower) && Option.isNone(upper) ? Option.none() : Option.some(bounds);
};
