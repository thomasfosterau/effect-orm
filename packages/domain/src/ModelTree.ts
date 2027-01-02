/**
 * A version tree from annotated models. The models package declares the tree
 * with effect-domain's `VersionTree.define` over fields annotated with
 * `effect-orm-model`'s `dbColumn`, importing no ORM; this module turns each
 * level's fields into columns, which `VersionTree.tables` and `views` take.
 *
 *     // The models package:
 *     export const works = VersionTree.define(
 *       {
 *         work: { columns: Work.fields },
 *         book: { parent: "work", leaf: Book.fields },
 *       },
 *       { columnName: Annotation.columnName },
 *     );
 *
 *     // The database package:
 *     const tree = ModelTree.make(works, { builders, resolveReference: references.resolve });
 *     const tables = VersionTree.tables(tree, {
 *       levels: { book: { constraints: Derive.checks(Book.fields) } },
 *     });
 */
import type * as Model from "@thomasfosterau/effect-domain/VersionTree";
import * as Derive from "@thomasfosterau/effect-orm-model/Derive";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import * as VersionTree from "./VersionTree.ts";

type Simplify<A> = { [K in keyof A]: A[K] } & {};

type ColumnsAt<E, K extends string, B extends Derive.Builders> = E extends {
  readonly [Q in K]: infer F;
}
  ? { readonly [Q in K]: Simplify<Derive.ColumnsOf<F, B>> }
  : {};

type KeyedAt<E, B extends Derive.Builders> = E extends {
  readonly keyed: { readonly name: infer N; readonly columns: infer F };
}
  ? {
      readonly keyed: { readonly name: N; readonly columns: Simplify<Derive.ColumnsOf<F, B>> };
    }
  : {};

/** The declaration a tree of annotated fields `S` becomes with the registry `B`. */
export type SpecOf<S, B extends Derive.Builders> = {
  readonly [K in keyof S]: Simplify<
    Pick<S[K], keyof S[K] & ("parent" | "kind")> &
      ColumnsAt<S[K], "columns", B> &
      ColumnsAt<S[K], "leaf", B> &
      KeyedAt<S[K], B>
  >;
};

/** How to make the columns: the builder of each kind, where foreign keys point, and generated columns. */
export interface Options<
  B extends Derive.Builders,
  Generated = never,
> extends Derive.ColumnsOptions<Generated> {
  readonly builders: B;
}

type FieldsSpec = Model.LevelSpec<string, Schema.Top>;

/**
 * The version tree of a checked tree of annotated fields: every level as
 * declared, its annotated fields as columns. Fields without an annotation are
 * left out. A level's columns that no annotation describes go in
 * `VersionTree.tables`'s `levels`, and so do its constraints, those of
 * `Derive.typedReferences` included.
 *
 * Throws core's `DeclarationError` for a kind with no builder or a foreign
 * key without `resolveReference`, and effect-domain's for a tree that the
 * derived columns make invalid.
 */
export const make = <S, const B extends Derive.Builders, Generated = never>(
  tree: Model.Tree<S>,
  { builders, ...options }: Options<B, Generated>,
): VersionTree.Tree<SpecOf<S, B>> => {
  const columns = Derive.columnsWith(builders, options);
  // SAFETY: a checked tree's spec is a record of levels, and only fields carry annotations to read.
  const levels = tree.spec as Readonly<Record<string, FieldsSpec>>;
  const columnsIn = (fields: Option.Option<Schema.Struct.Fields>) =>
    Option.getOrUndefined(Option.map(fields, columns));
  const spec = Record.map(levels, ({ columns: shared, leaf, keyed, ...level }) =>
    definedKeys({
      ...level,
      columns: columnsIn(Option.fromUndefinedOr(shared)),
      leaf: columnsIn(Option.fromUndefinedOr(leaf)),
      keyed:
        keyed === undefined ? undefined : { name: keyed.name, columns: columns(keyed.columns) },
    }),
  );
  // SAFETY: each level keeps its parent and kind, and its fields become the columns `SpecOf` names.
  return VersionTree.define(spec) as unknown as VersionTree.Tree<SpecOf<S, B>>;
};
