import * as Schema from "effect/Schema";

/**
 * A float as SQL stores it. `double precision`, `real` and SQLite's REAL hold
 * `NaN` and `±Infinity`, so a column of them must read and write those too.
 */
export const Float = Schema.Number.annotate({
  identifier: "Float",
  description: "a SQL float, NaN and ±Infinity included",
});
/** The type `Float` decodes to. */
export type Float = typeof Float.Type;

/** {@link Float}, also from the text some drivers return. */
export const FloatOrText = Schema.Union([Float, Schema.NumberFromString]);
/** The type `FloatOrText` decodes to. */
export type FloatOrText = typeof FloatOrText.Type;
