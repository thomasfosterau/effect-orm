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

/** `fields` without the keys whose value is `undefined`. */
export const definedKeys = <A extends object>(fields: A): DefinedKeys<A> =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as DefinedKeys<A>;

/** A `T` from fields whose optional keys may be `undefined`, those keys left out. */
export const defined = <T extends object>(fields: Loose<T>): T => definedKeys(fields) as T;
