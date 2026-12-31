import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Predicate from "effect/Predicate";

/** Options replaced by their value or `null`, so expectations can be written as plain data. */
export const plain = (value: unknown): unknown => {
  if (Option.isOption(value)) return Option.isSome(value) ? plain(value.value) : null;
  if (Array.isArray(value)) return value.map(plain);
  if (Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype)
    return Record.fromEntries(
      Record.toEntries(value).map(([key, innerValue]) => [key, plain(innerValue)]),
    );
  return value;
};
