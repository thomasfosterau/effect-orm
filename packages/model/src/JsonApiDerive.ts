/**
 * The derivation's JSON:API projection: resource-shaped wrappers over
 * `./Derive` for `Resource.make` definitions.
 *
 * @module JsonApiDerive
 */

import type * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import type { AnyExpr } from "@thomasfosterau/effect-orm/Expr";
import {
  deriveCheckConstraintsFrom,
  deriveColumnsWith,
  type ColumnBuilders,
  type DerivedColumns,
  type DeriveOptions,
} from "./Derive.ts";
import {
  resourceColumnBounds,
  resourceColumns,
  type AnyResource,
  type ResourceColumnsMetaOf,
} from "./JsonApi.ts";

/** The column builders a resource's annotated attributes produce against registry `B`. */
export type DerivedResourceColumns<
  R extends AnyResource,
  B extends ColumnBuilders,
> = DerivedColumns<ResourceColumnsMetaOf<R>, B>;

/** Bind `deriveResourceColumns` to a builder registry. */
export const deriveResourceColumnsWith = <B extends ColumnBuilders>(
  builders: B,
  options: DeriveOptions = {},
): (<R extends AnyResource>(resource: R) => DerivedResourceColumns<R, B>) => {
  const derive = deriveColumnsWith(builders, options);
  return <R extends AnyResource>(resource: R): DerivedResourceColumns<R, B> =>
    // SAFETY: `resourceColumns` projects exactly the annotated attributes
    // `ResourceColumnsMetaOf` keys, so the derived map is the one it describes.
    derive.fromMeta(resourceColumns(resource)) as DerivedResourceColumns<R, B>;
};

/**
 * The `CHECK` constraints a resource's numeric-bound checks imply, named
 * `${tableName}_${column}_${suffix}` unless the annotation pins a
 * `checkName`; see `Derive.deriveCheckConstraintsFrom`.
 */
export const deriveCheckConstraints =
  (resource: AnyResource, tableName: string) =>
  (table: Readonly<Record<string, AnyExpr>>): Array<Constraint.AnyConstraint> =>
    deriveCheckConstraintsFrom(resourceColumnBounds(resource), tableName)(table);
