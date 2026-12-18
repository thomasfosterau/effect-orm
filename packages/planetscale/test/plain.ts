import * as Option from "effect/Option";
import * as R from "effect/Record";
import * as P from "effect/Predicate";

/** Options replaced by their value or `null`, so expectations can be written as plain data. */
export const plain = (value: unknown): unknown => {
  if (Option.isOption(value)) return Option.isSome(value) ? plain(value.value) : null;
  if (Array.isArray(value)) return value.map(plain);
  if (P.isObject(value) && Object.getPrototypeOf(value) === Object.prototype)
    return R.fromEntries(R.toEntries(value).map(([k, v]) => [k, plain(v)]));
  return value;
};
