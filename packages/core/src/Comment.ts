/**
 * `COMMENT ON`: a comment on a table, view or any other schema object,
 * kept in the schema for the people and tools that read it. Columns take
 * theirs with `Column...comment(text)`.
 *
 *     const users = comment(Table.make("users", { ... }), "One row per account")
 *
 * The migrator sets a comment after creating the object and changes it in
 * place. SQLite keeps no comments: there they are left out.
 */
import * as Option from "effect/Option";
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";

/** The same table or schema object with this comment, or with none for `undefined`. */
export const comment = <O extends Table.AnyTable | SchemaObject.SchemaObject>(
  object: O,
  text?: string,
): O => {
  if (SchemaObject.isSchemaObject(object)) {
    // SAFETY: `withComment` copies the schema object, changing only its comment.
    return SchemaObject.withComment(object, text) as O;
  }
  const tableMeta = Table.meta(object);
  return { ...object, [Table.TableTypeId]: { ...tableMeta, comment: text } };
};

/** An object's comment, if it has one. */
export const commentOf = (
  object: Table.AnyTable | SchemaObject.SchemaObject,
): Option.Option<string> =>
  Option.fromUndefinedOr(
    SchemaObject.isSchemaObject(object)
      ? SchemaObject.get(object).comment
      : Table.meta(object).comment,
  );
