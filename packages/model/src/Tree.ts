/**
 * A checked model tree (`Annotation.defineTree`, `JsonApi.defineResourceTree`)
 * as the declaration `@thomasfosterau/effect-orm-pg/VersionTree` builds its
 * tables and views from: every annotated column derived through a builder
 * registry, plus the columns a consumer adds per level.
 *
 * @module Tree
 */
import type * as VersionTree from "@thomasfosterau/effect-orm-pg/VersionTree";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import type { DbColumn } from "./Annotation.ts";
import {
  type ColumnBuilders,
  type DeriveOptions,
  type DerivedColumns,
  deriveColumnsWith,
} from "./Derive.ts";
import { DerivationError } from "./internal/derivationError.ts";
import type { AnyTreeColumnsMeta, Tree } from "./internal/tree.ts";

type Simplify<A> = { [K in keyof A]: A[K] } & {};

/** Columns a consumer adds to one level, beside the derived ones. */
export interface LevelExtras {
  /** Added to the level's version table (`columns`). */
  readonly columns?: VersionTree.Columns;
  /** Added to a leaf's own columns (`leaf`). */
  readonly leaf?: VersionTree.Columns;
}

/** The options {@link versionTreeSpec} takes. */
export interface VersionTreeSpecOptions<B extends ColumnBuilders, X> extends DeriveOptions {
  /** The registry each annotation's `pg` kind selects a builder from. */
  readonly builders: B;
  /** Columns added per level, keyed by level name. */
  readonly levels?: X;
}

type ParentOf<E> = E extends { readonly parent: infer P extends string }
  ? P
  : E extends { readonly parent: readonly [infer P extends string] }
    ? P
    : never;

type Extra<X, K, P extends keyof LevelExtras> = K extends keyof X
  ? X[K] extends { readonly [Q in P]: infer C extends VersionTree.Columns }
    ? C
    : {}
  : {};

type MetaOf<M, K, P extends string> = K extends keyof M
  ? M[K] extends { readonly [Q in P]: infer C }
    ? C
    : {}
  : {};

/** The `VersionTree.define` declaration {@link versionTreeSpec} builds. */
export type VersionTreeSpecOf<S, M, B extends ColumnBuilders, X> = {
  readonly [K in keyof S]: Simplify<
    ([ParentOf<S[K]>] extends [never] ? {} : { readonly parent: ParentOf<S[K]> }) & {
      readonly columns: Simplify<DerivedColumns<MetaOf<M, K, "level">, B> & Extra<X, K, "columns">>;
    } & (S[K] extends { readonly leaf: unknown }
        ? {
            readonly leaf: Simplify<DerivedColumns<MetaOf<M, K, "leaf">, B> & Extra<X, K, "leaf">>;
          }
        : {}) &
      (S[K] extends { readonly kind: "fact-scoped" } ? { readonly kind: "fact-scoped" } : {}) &
      (S[K] extends { readonly keyed: { readonly name: infer N extends string } }
        ? {
            readonly keyed: {
              readonly name: N;
              readonly columns: DerivedColumns<MetaOf<M, K, "keyed">, B>;
            };
          }
        : {})
  >;
};

const withExtras = (
  derived: Readonly<Record<string, unknown>>,
  extras: VersionTree.Columns | undefined,
  where: string,
): Readonly<Record<string, unknown>> => {
  if (extras === undefined) return derived;
  const clash = Arr.findFirst(R.keys(extras), (key) => Object.hasOwn(derived, key));
  if (Option.isSome(clash))
    throw new DerivationError({
      message: `${where}: column '${clash.value}' is both derived and added`,
    });
  return { ...derived, ...extras };
};

/**
 * The `VersionTree.define` declaration for a checked model tree. Each level's
 * annotated columns become builders through `builders`, named, nullable,
 * defaulted and referenced as `Derive.deriveColumnsWith` does, and `levels`
 * adds the columns no annotation can express (generated search vectors, say).
 *
 * Throws {@link DerivationError} at module load for a level with several
 * parents (VersionTree has no multi-parent levels), a kind with no builder,
 * or a column both derived and added.
 */
export const versionTreeSpec = <
  S,
  M,
  B extends ColumnBuilders,
  const X extends { readonly [K in keyof S]?: LevelExtras } = {},
>(
  tree: Tree<S, M>,
  options: VersionTreeSpecOptions<B, X>,
): VersionTreeSpecOf<S, M, B, X> => {
  const derive = deriveColumnsWith(options.builders, options);
  const extras: Readonly<Record<string, LevelExtras | undefined>> = options.levels ?? {};
  const fromMeta = (meta: Readonly<Record<string, DbColumn>>) => derive.fromMeta({ ...meta });
  const spec = R.fromEntries(
    Arr.map(tree.levels, (level) => {
      if (level.parents.length > 1)
        throw new DerivationError({
          message: `level '${level.name}' has several parents, which a version tree can't hold`,
        });
      const extra = extras[level.name];
      const entry = {
        ...Option.match(level.parent, { onNone: () => ({}), onSome: (parent) => ({ parent }) }),
        columns: withExtras(fromMeta(level.levelColumns), extra?.columns, level.name),
        ...(level.isLeaf && {
          leaf: withExtras(fromMeta(level.leafColumns), extra?.leaf, level.name),
        }),
        ...(level.kind === "fact-scoped" && { kind: "fact-scoped" as const }),
        ...Option.match(level.keyed, {
          onNone: () => ({}),
          onSome: (keyed) => ({ keyed: { name: keyed.name, columns: fromMeta(keyed.columns) } }),
        }),
      };
      return [level.name, entry] as const;
    }),
  );
  // SAFETY: one entry per level of `tree`, shaped as `VersionTreeSpecOf` maps
  // the level's declaration and column metadata.
  return spec as unknown as VersionTreeSpecOf<S, M, B, X>;
};

/** The default column metadata, re-exported for consumers naming a tree's type. */
export type { AnyTreeColumnsMeta };
