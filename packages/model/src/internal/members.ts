import * as Predicate from "effect/Predicate";
import * as SchemaAST from "effect/SchemaAST";

const isOption = (ast: SchemaAST.Declaration): boolean => {
  const representation = ast.annotations?.["representation"];
  return (
    Predicate.hasProperty(representation, "id") && representation.id === "effect/schema/Option"
  );
};

/**
 * The value schemas one step inside a nullable or optional one: a union's
 * members without `null` and `undefined`, or what an `Option` holds. Other
 * declarations (`HashSet`, `Chunk`) hold many values, so none of their
 * parameters describes the column's own value.
 */
export const members = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> => {
  const inner = SchemaAST.isUnion(ast)
    ? ast.types
    : SchemaAST.isDeclaration(ast) && isOption(ast)
      ? ast.typeParameters
      : [];
  return inner.filter((member) => !SchemaAST.isNull(member) && !SchemaAST.isUndefined(member));
};
