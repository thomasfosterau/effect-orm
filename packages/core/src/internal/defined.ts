import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
/**
 * Objects for types with optional keys (`exactOptionalPropertyTypes`): a key
 * whose value is `undefined` is left out rather than set to `undefined`.
 * The dialect packages use it too.
 */
type DefinedKeys<A> = {
  readonly [K in keyof A as undefined extends A[K] ? never : K]: A[K];
} & {
  readonly [K in keyof A as undefined extends A[K] ? K : never]?: Exclude<A[K], undefined>;
};

type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];

/** `T`, where an optional key may also be given as `undefined`. */
type Loose<T> = { readonly [K in Exclude<keyof T, OptionalKeys<T>>]: T[K] } & {
  readonly [K in OptionalKeys<T>]?: T[K] | undefined;
};

/** An argument a caller may leave out of a list by passing `undefined`: an optional condition. */
export type Omittable<T> = T | undefined;

/** `fields` without the keys whose value is `undefined`. */
export const definedKeys = <A extends object>(fields: A): DefinedKeys<A> =>
  // SAFETY: `DefinedKeys<A>` is `A` with the keys whose value is `undefined` left out, which this
  // filter does.
  Record.fromEntries(
    Record.toEntries(fields).filter(([, value]) => value !== undefined),
  ) as DefinedKeys<A>;

/** A `T` from fields whose optional keys may be `undefined`, those keys left out. */
export const defined = <T extends object>(fields: Loose<T>): T =>
  // SAFETY: leaving out the `undefined` keys of a `Loose<T>` gives a `T`.
  definedKeys(fields) as T;

/** The entries of `fields` whose value is not `undefined`, for objects with optional keys. */
export const definedEntries = <A extends object>(
  fields: A,
): globalThis.Array<[keyof A & string, Exclude<A[keyof A], undefined>]> =>
  Array.filterMap(Struct.keys(fields), (key) => {
    const value = fields[key];
    // SAFETY: `value` was just checked not to be `undefined`.
    return value === undefined
      ? Result.failVoid
      : Result.succeed([key, value as Exclude<A[keyof A], undefined>] as [
          keyof A & string,
          Exclude<A[keyof A], undefined>,
        ]);
  });
