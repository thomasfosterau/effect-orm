/**
 * pgvector: the extension, the `vector` column type and its distances.
 * Declare `Pgvector.extension` in the database, and use the column and
 * functions from this module (or `Column.vector` and `Search`):
 *
 *     const items = Table.make("items", {
 *       id: Column.integer().autoIncrement(),
 *       embedding: Pgvector.vector(1536),
 *     })
 *     const app = Database.make("app", Pgvector.extension, items)
 *
 *     db.select().from(items).orderBy(Pgvector.cosineDistance(items.embedding, query)).limit(10)
 *
 * A `vector` column requires the extension, so leaving it out of the
 * database is a type error.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Dialect, Requirement } from "@thomasfosterau/effect-orm";
import type { ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Extension from "./Extension.ts";

export { cosineDistance, l1Distance, l2Distance, negativeInnerProduct } from "./Search.ts";

/**
 * The `vector` extension. Declare it (or `Pgvector.extension.with(...)`) in
 * the database of any table with a `vector` column.
 */
export const extension: Extension.Extension<"vector"> = Extension.make("vector");

/** pgvector's text form, `[1,2,3]`. */
export const codec = (dimensions: number): Schema.Codec<ReadonlyArray<number>, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Array(Schema.Finite).check(
        Schema.makeFilter(
          (v) => v.length === dimensions || `Expected a vector of ${dimensions} dimensions`,
        ),
      ),
      SchemaTransformation.transformEffect<ReadonlyArray<number>, string>({
        decode: (text) => {
          const values = text
            .replace(/^\[|\]$/g, "")
            .split(",")
            .map(Number);
          return text.startsWith("[") && values.every(Number.isFinite)
            ? Effect.succeed(values)
            : Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a vector" }, text));
        },
        encode: (values) => Effect.succeed(`[${values.join(",")}]`),
      }),
    ),
  );

/** A `vector(dimensions)` column, decoded as an array of numbers. */
export const vector = (
  dimensions: number,
): ColumnBuilder<
  Dialect.With<Requirement.With<Schema.Codec<ReadonlyArray<number>, string>, "vector">, "postgres">
> => extension.type(`vector(${dimensions})`, codec(dimensions), { readAs: "text" });
