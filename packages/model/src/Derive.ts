/**
 * Effect Schema → effect-orm derivation: turns `dbColumn` metadata into
 * effect-orm column builders through a consumer's builder registry, and
 * numeric bounds into `CHECK` constraints.
 *
 * @module Derive
 */

import type { AnyColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { type AnyExpr, sql } from "@thomasfosterau/effect-orm/Expr";
import * as Arr from "effect/Array";
import * as R from "effect/Record";
import type * as Schema from "effect/Schema";
import { DerivationError } from "./internal/derivationError.ts";
import {
  fieldColumnBounds,
  fieldColumns,
  type ColumnBounds,
  type DbColumn,
  type DbColumnReference,
  type FieldColumnsMetaOf,
} from "./Annotation.ts";

/**
 * A construction-time derivation failure, thrown at module load when a table
 * cannot be built from its declarations.
 */
export { DerivationError };

/**
 * A registry mapping column kinds to effect-orm column builders: one
 * function per kind, returning a fresh NOT NULL builder. The derivation names
 * the column, makes it nullable, sets its default and its foreign key. The
 * consumer supplies the registry; the package provides no fixed set.
 */
export type ColumnBuilders<Kind extends string = string> = Record<Kind, () => AnyColumnBuilder>;

type Builder<B extends ColumnBuilders, P extends keyof B> = ReturnType<B[P]>;
type Nullable<X> = X extends { nullable(): infer R } ? R : X;
type HasDefault<X> = X extends { default(value: never): infer R } ? R : X;
type WithNotNull<X, N> = N extends true ? X : Nullable<X>;
type WithDefault<X, M> = M extends { readonly default: boolean | number | string }
  ? HasDefault<X>
  : X;

/**
 * The column builder one `dbColumn` annotation produces against registry `B`:
 * `.nullable()` unless `notNull` is `true`, then `.default()` when a
 * `default` is declared, the order the derivation applies them in.
 */
export type BuilderFor<M, B extends ColumnBuilders> = M extends {
  readonly pg: infer P;
  readonly notNull: infer N;
}
  ? P extends keyof B
    ? WithDefault<WithNotNull<Builder<B, P>, N>, M>
    : AnyColumnBuilder
  : AnyColumnBuilder;

/** The column builders a `dbColumn` metadata map produces against registry `B`, keyed per entry. */
export type DerivedColumns<Meta, B extends ColumnBuilders> = {
  readonly [K in keyof Meta]: BuilderFor<Meta[K], B>;
};

/**
 * Optional hooks for {@link deriveColumnsWith}. `resolveReference` turns a
 * column's {@link DbColumnReference} name pair into the column thunk
 * `.references()` needs. Without it, a `references` annotation is a
 * configuration error (throws). `./References` ships one implementation.
 */
export interface DeriveOptions {
  readonly resolveReference?: ((reference: DbColumnReference) => () => any) | undefined;
}

/** The pair {@link deriveColumnsWith} returns for registry `B`. */
export interface DeriveColumns<B extends ColumnBuilders> {
  /** Derive the builders an already-projected metadata map declares. */
  readonly fromMeta: <Meta extends Record<string, DbColumn>>(
    metas: Meta,
  ) => DerivedColumns<Meta, B>;
  /** Derive the builders a `Schema.Struct`'s annotated fields declare. */
  readonly fromFields: <F extends Schema.Struct.Fields>(
    fields: F,
  ) => DerivedColumns<FieldColumnsMetaOf<F>, B>;
}

/**
 * Build a derivation bound to a builder registry. Each column is the kind's
 * builder, named after the annotation's `column`, `.nullable()` unless
 * `notNull`, with its `default` and its foreign key. Throws
 * {@link DerivationError} at module load for a kind the registry lacks, or a
 * reference with no `resolveReference` hook.
 */
export const deriveColumnsWith = <B extends ColumnBuilders>(
  builders: B,
  options: DeriveOptions = {},
): DeriveColumns<B> => {
  const buildColumn = (meta: DbColumn): AnyColumnBuilder => {
    const build: (() => AnyColumnBuilder) | undefined = builders[meta.pg];
    if (build === undefined) {
      throw new DerivationError({
        message: `no builder registered for column kind '${meta.pg}'`,
      });
    }
    let column: AnyColumnBuilder = build().named(meta.column);
    if (!meta.notNull) column = column.nullable();
    if (meta.default !== undefined) column = column.default(meta.default);
    if (meta.references !== undefined) {
      if (options.resolveReference === undefined) {
        throw new DerivationError({
          message: `column '${meta.column}' declares a reference but no resolveReference hook was provided`,
        });
      }
      column = column.references(options.resolveReference(meta.references), {
        onDelete: meta.references.onDelete,
        onUpdate: meta.references.onUpdate,
      });
    }
    return column;
  };
  const buildColumns = (metas: Record<string, DbColumn>): Record<string, AnyColumnBuilder> =>
    R.fromEntries(
      Arr.map(R.toEntries(metas), ([name, meta]) => [name, buildColumn(meta)] as const),
    );

  return {
    fromMeta: <Meta extends Record<string, DbColumn>>(metas: Meta): DerivedColumns<Meta, B> =>
      // SAFETY: `buildColumns` maps every key of `metas` to the builder its
      // `pg` kind selects, nullable and defaulted exactly as `DerivedColumns` says.
      buildColumns(metas) as DerivedColumns<Meta, B>,
    fromFields: <F extends Schema.Struct.Fields>(
      fields: F,
    ): DerivedColumns<FieldColumnsMetaOf<F>, B> =>
      // SAFETY: `fieldColumns` projects exactly the annotated fields
      // `FieldColumnsMetaOf` keys, and `buildColumns` maps each as in `fromMeta`.
      buildColumns(fieldColumns(fields)) as DerivedColumns<FieldColumnsMetaOf<F>, B>,
  };
};

// ── CHECK-constraint derivation ───────────────────────────────────────

/** A number rendered inline into the CHECK expression (never a bind parameter). */
const literal = (value: number) => sql.raw(String(value));

/**
 * The constraint-name suffix a set of bounds earns: `range` when bounded on
 * both sides; `non_negative` for an inclusive minimum of `0` alone; `min` /
 * `max` for the other one-sided bounds.
 */
const boundSuffix = (bounds: ColumnBounds): string => {
  const hasMin = bounds.minimum !== undefined || bounds.exclusiveMinimum !== undefined;
  const hasMax = bounds.maximum !== undefined || bounds.exclusiveMaximum !== undefined;
  if (hasMin && hasMax) return "range";
  if (!hasMin) return "max";
  return bounds.minimum === 0 ? "non_negative" : "min";
};

/** The per-side comparisons for a bound set (exclusive bounds win their side). */
const comparisonParts = (column: AnyExpr, bounds: ColumnBounds): Array<AnyExpr> => {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = bounds;
  const parts: Array<AnyExpr> = [];
  if (exclusiveMinimum !== undefined) parts.push(sql`${column} > ${literal(exclusiveMinimum)}`);
  else if (minimum !== undefined) parts.push(sql`${column} >= ${literal(minimum)}`);
  if (exclusiveMaximum !== undefined) parts.push(sql`${column} < ${literal(exclusiveMaximum)}`);
  else if (maximum !== undefined) parts.push(sql`${column} <= ${literal(maximum)}`);
  return parts;
};

/** One column's bound: `BETWEEN` when inclusive on both sides, else the comparisons joined by `AND`. */
const boundExpression = (column: AnyExpr, bounds: ColumnBounds): AnyExpr =>
  bounds.minimum !== undefined && bounds.maximum !== undefined
    ? sql`${column} BETWEEN ${literal(bounds.minimum)} AND ${literal(bounds.maximum)}`
    : sql.join(comparisonParts(column, bounds), " AND ");

/**
 * The `CHECK` constraints a bounds map implies, one per bounded column, named
 * `${tableName}_${column}_${suffix}` unless the annotation pins a
 * `checkName`. A nullable column's expression is guarded with
 * `col IS NULL OR …`.
 *
 * Returns a callback for a table's constraints: it receives the table's
 * columns keyed by field. A bounded field the table has no column for throws
 * {@link DerivationError}.
 */
export const deriveCheckConstraintsFrom =
  (bounds: Record<string, ColumnBounds>, tableName: string) =>
  (table: Readonly<Record<string, AnyExpr>>): Array<Constraint.AnyConstraint> =>
    Arr.map(R.toEntries(bounds), ([field, columnBounds]) => {
      const column = table[field];
      if (column === undefined) {
        throw new DerivationError({
          message:
            `attribute '${field}' declares numeric bounds but ` +
            `table '${tableName}' has no column for it`,
        });
      }
      const expression = boundExpression(column, columnBounds);
      const guarded = columnBounds.column.notNull
        ? expression
        : sql`${column} IS NULL OR ${expression}`;
      const name =
        columnBounds.column.checkName ??
        `${tableName}_${columnBounds.column.column}_${boundSuffix(columnBounds)}`;
      return Constraint.check(name, guarded);
    });

/**
 * {@link deriveCheckConstraintsFrom} over a `Schema.Struct`'s fields: the
 * bounds its `Schema.isGreaterThanOrEqualTo` / `isBetween` checks declare
 * become the table's `CHECK` constraints.
 */
export const deriveFieldCheckConstraints =
  (fields: Schema.Struct.Fields, tableName: string) =>
  (table: Readonly<Record<string, AnyExpr>>): Array<Constraint.AnyConstraint> =>
    deriveCheckConstraintsFrom(fieldColumnBounds(fields), tableName)(table);
