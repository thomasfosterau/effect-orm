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
import * as SchemaObject from "./SchemaObject.ts";
import * as Table from "./Table.ts";

/** The same table or schema object with this comment, or with none for `undefined`. */
export const comment = <O extends Table.AnyTable | SchemaObject.SchemaObject>(
  object: O,
  text: string | undefined,
): O => {
  if (SchemaObject.isSchemaObject(object)) return SchemaObject.withComment(object, text) as O;
  const m = Table.meta(object as Table.AnyTable);
  return { ...object, [Table.TableTypeId]: { ...m, comment: text } } as O;
};

/** An object's comment, if it has one. */
export const commentOf = (object: Table.AnyTable | SchemaObject.SchemaObject): string | undefined =>
  SchemaObject.isSchemaObject(object)
    ? SchemaObject.get(object).comment
    : Table.meta(object as Table.AnyTable).comment;
