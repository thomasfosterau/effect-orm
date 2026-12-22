/**
 * A row as the driver returns it, or the column values of one before a
 * schema encodes them: keyed by column, its values are unknown until a
 * table's or selection's schema decodes or encodes them.
 */
export type Row = Readonly<Record<string, unknown>>;

/** A {@link Row} being built up, one column at a time. */
export type MutableRow = Record<string, unknown>;

/**
 * An object from outside the library's types, such as parsed JSON, a
 * module's exports or a dialect's options: its fields are checked where they
 * are read.
 */
export type UnknownFields = Readonly<Record<string, unknown>>;

/** {@link UnknownFields} being built up, one field at a time. */
export type MutableFields = Record<string, unknown>;

/**
 * Columns `K` whose values are opaque, read back and passed along but never
 * inspected, such as a recursive query's `SEARCH` and `CYCLE` columns.
 */
export type OpaqueColumns<K extends string> = { readonly [P in K]: unknown };

/** An object type of any fields, to constrain a type parameter that takes any selection or row. */
export type AnyFields = Record<string, any>;
