/**
 * The error thrown for a declaration the library can't accept.
 */
import * as Schema from "effect/Schema";

/**
 * A table, column, index, query or other declaration the library can't
 * accept, such as a constraint on a column the table doesn't have. Thrown
 * while the declaration is built, before anything runs: a defect in the code
 * that declares it, so nothing catches it on the error channel.
 *
 * A `Schema.TaggedError`, so a test can match it by tag.
 */
export class DeclarationError extends Schema.TaggedError<DeclarationError>(
  "effect-orm/DeclarationError",
)("DeclarationError", {
  message: Schema.String,
}) {}
