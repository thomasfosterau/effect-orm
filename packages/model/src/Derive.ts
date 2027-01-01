/**
 * Turns a model's column annotations (see `Annotation`) into a table: column
 * builders from a registry the application supplies, and CHECK constraints
 * from the literals and numeric bounds its schemas already state.
 *
 *     const columns = Derive.columnsWith(
 *       { text: () => Column.text(), integer: () => Column.integer() },
 *       { resolveReference: references.resolve },
 *     );
 *
 *     export const articles = Table.make(
 *       "articles",
 *       { id: Column.integer().autoIncrement(), ...columns(Article.fields) },
 *       Derive.checks(Article.fields),
 *     );
 */
import type { AnyColumnBuilder, ColumnBuilder, ColumnRef } from "@thomasfosterau/effect-orm/Column";
import * as Constraint from "@thomasfosterau/effect-orm/Constraint";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import { type AnyExpr, sql } from "@thomasfosterau/effect-orm/Expr";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import * as Annotation from "./Annotation.ts";

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/**
 * A function per column kind, each making a fresh builder. The derivation
 * names the column and makes it nullable, so a builder leaves both out.
 */
export type Builders = Readonly<Record<string, () => AnyColumnBuilder>>;

/** The builder an annotation `M` gives with the registry `B`. */
export type BuilderFor<M, B extends Builders> = M extends {
  readonly kind: infer K extends keyof B;
  readonly notNull: infer N;
}
  ? ReturnType<B[K]> extends ColumnBuilder<
      infer S,
      infer NotNull,
      infer HasDefault,
      infer PrimaryKey,
      infer Generated,
      infer Ref
    >
    ? ColumnBuilder<
        S,
        N extends true ? NotNull : false,
        M extends { readonly default: Annotation.DbColumn["default"] } ? true : HasDefault,
        PrimaryKey,
        Generated,
        M extends { readonly references: Annotation.DbColumnReference } ? ColumnRef<S["Type"]> : Ref
      >
    : never
  : AnyColumnBuilder;

/** The builders a struct's annotated fields give with the registry `B`, by field. */
export type ColumnsOf<F, B extends Builders> = {
  readonly [K in keyof Annotation.FieldColumns<F>]: BuilderFor<Annotation.FieldColumns<F>[K], B>;
};

export interface ColumnsOptions {
  /**
   * The column a foreign key's annotation names: `References.make().resolve`,
   * or any function of the kind. An annotation with `references` throws
   * without it.
   */
  readonly resolveReference?: (reference: Annotation.DbColumnReference) => () => ColumnRef<unknown>;
}

const fail = (message: string): never => {
  throw new DeclarationError({ message });
};

const columnFrom = (
  meta: Annotation.DbColumn,
  builders: Builders,
  { resolveReference }: ColumnsOptions,
): AnyColumnBuilder => {
  const build = Object.hasOwn(builders, meta.kind) ? builders[meta.kind] : undefined;
  if (build === undefined)
    return fail(`The column "${meta.column}" is of kind "${meta.kind}", which has no builder`);
  const named = build().named(meta.column);
  const nullable: AnyColumnBuilder = meta.notNull ? named : named.nullable();
  const column = meta.default === undefined ? nullable : nullable.default(meta.default);
  if (meta.references === undefined) return column;
  if (resolveReference === undefined)
    return fail(
      `The column "${meta.column}" references "${meta.references.table}"."${meta.references.column}", but no resolveReference was given`,
    );
  const { onDelete, onUpdate } = meta.references;
  return column.references(resolveReference(meta.references), definedKeys({ onDelete, onUpdate }));
};

/**
 * A function from a model's fields to the columns they annotate, to spread
 * into a table. Fields without an annotation are left out. Any fields do: a
 * `Schema.Struct`'s, a `Schema.Class`'s, or an `effect-jsonapi` resource's
 * `Resource.attributes(resource)`.
 *
 * Throws a `DeclarationError` for a kind with no builder, and for a foreign
 * key without `resolveReference`.
 */
export const columnsWith =
  <const B extends Builders>(builders: B, options: ColumnsOptions = {}) =>
  <F extends Schema.Struct.Fields>(fields: F): ColumnsOf<F, B> =>
    // SAFETY: each annotated field gets the builder `BuilderFor` computes: its kind's, nullable
    // unless `notNull`, with the default and the reference it names.
    Record.map(
      Annotation.fieldColumns(fields) as Readonly<Record<string, Annotation.DbColumn>>,
      (meta) => columnFrom(meta, builders, options),
    ) as unknown as ColumnsOf<F, B>;

// ---------------------------------------------------------------------------
// CHECK constraints
// ---------------------------------------------------------------------------

/** What `Table.make` takes as its constraints: a function of the table. */
export type Checks = (table: Table.AnyTable) => ReadonlyArray<Constraint.Check<never>>;

export interface ChecksOptions {
  /** What the constraints' names start with. Defaults to the table's SQL name. */
  readonly prefix?: string;
}

/** A literal in DDL, which takes no parameters. */
const literal = (value: string | number): AnyExpr =>
  sql.raw(Predicate.isString(value) ? `'${value.replaceAll("'", "''")}'` : String(value));

const comparisons = (column: AnyExpr, bounds: Annotation.NumericBounds): ReadonlyArray<AnyExpr> =>
  Array.flatMap(
    [
      [">", bounds.exclusiveMinimum],
      [">=", bounds.minimum],
      ["<", bounds.exclusiveMaximum],
      ["<=", bounds.maximum],
    ] as const,
    ([operator, value]) =>
      value === undefined ? [] : [sql`${column} ${sql.raw(operator)} ${literal(value)}`],
  );

const within = (column: AnyExpr, bounds: Annotation.NumericBounds): AnyExpr =>
  bounds.minimum !== undefined && bounds.maximum !== undefined
    ? sql`${column} BETWEEN ${literal(bounds.minimum)} AND ${literal(bounds.maximum)}`
    : sql.join(comparisons(column, bounds), " AND ");

const boundsSuffix = (bounds: Annotation.NumericBounds): string => {
  const lower = bounds.minimum ?? bounds.exclusiveMinimum;
  const upper = bounds.maximum ?? bounds.exclusiveMaximum;
  if (lower === undefined) return "max";
  if (upper !== undefined) return "range";
  return bounds.minimum === 0 ? "non_negative" : "min";
};

const isBounds = Predicate.isTagged("Bounds");
const isLiterals = Predicate.isTagged("Literals");

const expression = (
  column: AnyExpr,
  { column: meta, allowed }: Annotation.RestrictedColumn,
): AnyExpr => {
  // NULL IN (...) is NULL, which a CHECK lets through, so a list of literals needs no guard.
  if (isLiterals(allowed))
    return sql`${column} IN (${sql.join(Array.map(allowed.values, literal), ", ")})`;
  const bounded = within(column, allowed.bounds);
  return meta.notNull ? bounded : sql`${column} IS NULL OR ${bounded}`;
};

const suffix = (allowed: Annotation.Allowed): string =>
  isLiterals(allowed) ? "valid" : boundsSuffix(allowed.bounds);

const checksOf =
  (
    fields: Schema.Struct.Fields,
    { prefix }: ChecksOptions,
    wanted: Predicate.Predicate<Annotation.Allowed>,
  ): Checks =>
  (table) => {
    const columns: Readonly<Record<string, Table.AnyColumn>> = Table.getColumns(table);
    const restricted = Record.filter(Annotation.fieldRestrictions(fields), ({ allowed }) =>
      wanted(allowed),
    );
    return Array.map(Record.toEntries(restricted), ([key, field]) => {
      const column = Option.getOrElse(Record.get(columns, key), () =>
        fail(
          `The field "${key}" limits what its column may hold, but the table "${Table.getName(table)}" has no column for it`,
        ),
      );
      const name =
        field.column.checkName ??
        `${prefix ?? Table.getName(table)}_${field.column.column}_${suffix(field.allowed)}`;
      // SAFETY: the expression reads only `table`'s own column, so it fits that table's constraints.
      return Constraint.check(name, expression(column, field) as unknown as AnyOwn);
    });
  };

type AnyOwn = Constraint.Check<never>["expression"];

/**
 * A CHECK for each annotated field whose schema limits its column's values,
 * so the database refuses what the model would:
 *
 * - string or number literals: `"status" IN ('draft', 'published')`, named
 *   `<table>_<column>_valid`;
 * - numeric checks (`isGreaterThan`, `isBetween`...): `"year" BETWEEN 1 AND
 *   9999`, or `"year" > 0`, named `<table>_<column>_range`, `_min`, `_max`, or
 *   `_non_negative` for a minimum of 0 alone. A nullable column may also be
 *   NULL.
 *
 * An annotation's `checkName` names the constraint instead. Pass it to
 * `Table.make`, or call it there beside other constraints:
 *
 *     Table.make("articles", columns, (t) => [
 *       ...Derive.checks(Article.fields)(t),
 *       Constraint.unique().on(t.slug),
 *     ]);
 */
export const checks = (fields: Schema.Struct.Fields, options: ChecksOptions = {}): Checks =>
  checksOf(fields, options, () => true);

/** `checks` for the numeric bounds alone, e.g. where the literals are Postgres enums. */
export const boundChecks = (fields: Schema.Struct.Fields, options: ChecksOptions = {}): Checks =>
  checksOf(fields, options, isBounds);

/** `checks` for the literals alone. */
export const literalChecks = (fields: Schema.Struct.Fields, options: ChecksOptions = {}): Checks =>
  checksOf(fields, options, isLiterals);
