import * as Schema from "effect/Schema";

/**
 * At most `length` characters, counted as Postgres counts them (code points),
 * for `varchar(length)` columns.
 */
export const isMaxChars = (length: number) =>
  Schema.makeFilter<string>(
    (text) => Array.from(text).length <= length || `Expected at most ${length} characters`,
    {
      identifier: "MaxChars",
      title: `at most ${length} characters`,
      description: "a string of at most this many code points",
    },
  );
