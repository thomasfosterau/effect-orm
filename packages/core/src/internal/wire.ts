/**
 * A value as SQL or a driver spells it: `null` is SQL NULL, read straight
 * from a row or written to a codec's encoded side. Decode it to an `Option`
 * before it leaves the module that read it.
 */
export type SqlNullable<T> = T | null;

/** `null` or `undefined`, for conditional types that test for absence. */
export type Nullish = null | undefined;

/** A JSON scalar, as a document holds it: `null` is JSON's own null. */
export type JsonScalar = string | number | boolean | null;
