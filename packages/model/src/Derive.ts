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

/** An annotation whose reference stores its target's type too. */
interface Typed {
  readonly references: { readonly typed: Annotation.TypedReference };
}

/** The key of a typed reference's type: `subjectId` gives `subjectType`. */
type TypeKey<K> = K extends `${infer Base}Id` ? `${Base}Type` : `${K & string}Type`;

/** The type columns of the typed references among the annotations `M`. */
type TypeColumnsOf<M, B extends Builders> = {
  readonly [K in keyof M as M[K] extends Typed ? TypeKey<K> : never]: M[K] extends {
    readonly notNull: infer N;
    readonly references: { readonly typed: { readonly kind: infer T } };
  }
    ? BuilderFor<{ readonly kind: T; readonly notNull: N }, B>
    : never;
};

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
        M extends { readonly generated: {} } ? true : Generated,
        M extends Typed
          ? Ref
          : M extends { readonly references: Annotation.DbColumnReference }
            ? ColumnRef<S["Type"]>
            : Ref
      >
    : never
  : AnyColumnBuilder;

/**
 * The builders a struct's annotated fields give with the registry `B`, by
 * field, and the type column of each typed reference.
 */
export type ColumnsOf<F, B extends Builders> = {
  readonly [K in keyof Annotation.FieldColumns<F>]: BuilderFor<Annotation.FieldColumns<F>[K], B>;
} & TypeColumnsOf<Annotation.FieldColumns<F>, B>;

/** Finds the column a foreign key's annotation names, such as `References.make().resolve`. */
export type ResolveReference = (
  reference: Annotation.DbColumnReference,
) => () => ColumnRef<unknown>;

export interface ColumnsOptions<Generated = never> {
  /**
   * The column a foreign key's annotation names: `References.make().resolve`,
   * or any function of the kind. An annotation with `references` throws
   * without it.
   */
  readonly resolveReference?: ResolveReference;
  /**
   * The expression of a generated column, from its annotation's `generated`.
   * `column` gives the column of another of the fields, by key:
   *
   *     generate: ({ lowerOf }: { readonly lowerOf: string }, column) =>
   *       sql`lower(${column(lowerOf)})`
   *
   * An annotation with `generated` throws without it. `Generated` should be
   * the type given to `Annotation.dbColumnFor`.
   */
  readonly generate?: (generated: Generated, column: (key: string) => AnyExpr) => AnyExpr;
}

const fail = (message: string): never => {
  throw new DeclarationError({ message });
};

const withReference = (
  column: AnyColumnBuilder,
  { column: name, references: reference }: Annotation.DbColumn,
  { resolveReference }: Pick<ColumnsOptions, "resolveReference">,
): AnyColumnBuilder => {
  // `typedReferences` makes the foreign key that covers the id and the type together.
  if (reference === undefined || reference.typed !== undefined) return column;
  if (resolveReference === undefined)
    return fail(
      `The column "${name}" references "${reference.table}"."${reference.column}", but no resolveReference was given`,
    );
  const { onDelete, onUpdate } = reference;
  return column.references(resolveReference(reference), definedKeys({ onDelete, onUpdate }));
};

const columnFrom = (
  meta: Annotation.DbColumn,
  builders: Builders,
  options: ColumnsOptions<unknown>,
  siblings: Annotations,
): AnyColumnBuilder => {
  const build = Object.hasOwn(builders, meta.kind) ? builders[meta.kind] : undefined;
  if (build === undefined)
    return fail(`The column "${meta.column}" is of kind "${meta.kind}", which has no builder`);
  const named = build().named(meta.column);
  const nullable: AnyColumnBuilder = meta.notNull ? named : named.nullable();
  const column = withReference(
    meta.default === undefined ? nullable : nullable.default(meta.default),
    meta,
    options,
  );
  if (meta.generated === undefined) return column;
  if (options.generate === undefined)
    return fail(`The column "${meta.column}" is generated, but no generate was given`);
  return column.generatedAlwaysAs(
    options.generate(meta.generated, (key) =>
      Option.match(Record.get(siblings, key), {
        onNone: () =>
          fail(`The generated column "${meta.column}" reads "${key}", which has no column`),
        onSome: (sibling) => sql.identifier(sibling.column),
      }),
    ),
  );
};

type Annotations = Readonly<Record<string, Annotation.DbColumn>>;

const typeKey = (key: string): string => `${key.replace(/Id$/, "")}Type`;

/** A typed reference's SQL name without `_id`: what its type column and constraints are named after. */
const baseName = (column: string): string => column.replace(/_id$/, "");

/** The annotations of a model's fields, each typed reference followed by its type's column. */
const annotationsOf = (fields: Schema.Struct.Fields): Annotations => {
  const own: Annotations = Annotation.fieldColumns(fields);
  return Record.fromEntries(
    Array.flatMap(Record.toEntries(own), ([key, meta]) => {
      const typed = meta.references?.typed;
      if (typed === undefined) return [[key, meta] as const];
      const type = typeKey(key);
      if (Record.has(own, type))
        return fail(`The field "${type}" has the key of the type stored with "${key}"`);
      return [
        [key, meta] as const,
        [
          type,
          { column: `${baseName(meta.column)}_type`, kind: typed.kind, notNull: meta.notNull },
        ] as const,
      ];
    }),
  );
};

/**
 * A function from a model's fields to the columns they annotate, to spread
 * into a table. Fields without an annotation are left out. Any fields do: a
 * `Schema.Struct`'s, a `Schema.Class`'s, or an `effect-jsonapi` resource's
 * `Resource.attributes(resource)`.
 *
 * A typed reference gives two columns, its id's and its type's, and needs
 * `typedReferences` for its constraints.
 *
 * Throws a `DeclarationError` for a kind with no builder, a foreign key
 * without `resolveReference`, and a generated column without `generate`.
 */
export const columnsWith =
  <const B extends Builders, Generated = never>(
    builders: B,
    options: ColumnsOptions<Generated> = {},
  ) =>
  <F extends Schema.Struct.Fields>(fields: F): ColumnsOf<F, B> => {
    const annotations = annotationsOf(fields);
    // SAFETY: each annotated field gets the builder `BuilderFor` computes: its kind's, nullable
    // unless `notNull`, with the default and the reference it names. `generate` is given what the
    // application's own annotations hold.
    return Record.map(annotations, (meta) =>
      columnFrom(meta, builders, options as ColumnsOptions<unknown>, annotations),
    ) as unknown as ColumnsOf<F, B>;
  };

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

const oneOf = (column: AnyExpr, values: ReadonlyArray<string | number>): AnyExpr =>
  sql`${column} IN (${sql.join(Array.map(values, literal), ", ")})`;

const expression = (
  column: AnyExpr,
  { column: meta, allowed }: Annotation.RestrictedColumn,
): AnyExpr => {
  // NULL IN (...) is NULL, which a CHECK lets through, so a list of literals needs no guard.
  if (isLiterals(allowed)) return oneOf(column, allowed.values);
  const bounded = within(column, allowed.bounds);
  return meta.notNull ? bounded : sql`${column} IS NULL OR ${bounded}`;
};

const suffix = (allowed: Annotation.Allowed): string =>
  isLiterals(allowed) ? "valid" : boundsSuffix(allowed.bounds);

/** A check over columns of the table it is for. */
const ownCheck = (name: string, condition: AnyExpr): Constraint.Check<never> =>
  // SAFETY: the callers' expressions read only the table's own columns, so they fit its constraints.
  Constraint.check(name, condition as unknown as Constraint.Check<never>["expression"]);

const columnOf = (table: Table.AnyTable, key: string, because: string): Table.AnyColumn => {
  const columns: Readonly<Record<string, Table.AnyColumn>> = Table.getColumns(table);
  return Option.getOrElse(Record.get(columns, key), () =>
    fail(
      `The field "${key}" ${because}, but the table "${Table.getName(table)}" has no column for it`,
    ),
  );
};

const checksOf =
  (
    fields: Schema.Struct.Fields,
    { prefix }: ChecksOptions,
    wanted: Predicate.Predicate<Annotation.Allowed>,
  ): Checks =>
  (table) => {
    const restricted = Record.filter(
      Annotation.fieldRestrictions(fields),
      ({ allowed, column }) => column.check !== false && wanted(allowed),
    );
    return Array.map(Record.toEntries(restricted), ([key, field]) => {
      const column = columnOf(table, key, "limits what its column may hold");
      const name =
        field.column.checkName ??
        `${prefix ?? Table.getName(table)}_${field.column.column}_${suffix(field.allowed)}`;
      return ownCheck(name, expression(column, field));
    });
  };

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
 * An annotation's `checkName` names the constraint instead, and `check: false`
 * makes none. Pass it to `Table.make`, or call it there beside other constraints:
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

// ---------------------------------------------------------------------------
// Typed references
// ---------------------------------------------------------------------------

/** What `Table.make` takes as its constraints: a function of the table. */
export type TypedReferences = (
  table: Table.AnyTable,
) => ReadonlyArray<Constraint.Check<never> | Constraint.ForeignKey<never>>;

export interface TypedReferencesOptions extends ChecksOptions {
  /** As in `ColumnsOptions`. It is asked for the id's column, then for the type's. */
  readonly resolveReference: ResolveReference;
}

const constraintsOf = (
  table: Table.AnyTable,
  key: string,
  meta: Annotation.DbColumn,
  reference: Annotation.DbColumnReference,
  typed: Annotation.TypedReference,
  { prefix, resolveReference }: TypedReferencesOptions,
): ReturnType<TypedReferences> => {
  const because = "is part of a typed reference";
  const id = columnOf(table, key, because);
  const type = columnOf(table, typeKey(key), because);
  const name = `${prefix ?? Table.getName(table)}_${baseName(meta.column)}`;
  const { onDelete, onUpdate } = reference;
  const family = Predicate.isFunction(typed.family) ? typed.family() : typed.family;
  if (family !== undefined && Array.isReadonlyArrayEmpty(family))
    return fail(`The reference "${meta.column}" allows no types`);
  const foreignKey = Constraint.foreignKey({
    name: `${name}_fk`,
    columns: [id, type],
    foreignColumns: [
      resolveReference(reference)(),
      resolveReference({ table: reference.table, column: typed.column })(),
    ],
    ...definedKeys({ onDelete, onUpdate }),
  });
  return [
    ...(meta.notNull
      ? []
      : [ownCheck(`${name}_null_pair`, sql`(${id} IS NULL) = (${type} IS NULL)`)]),
    ...(family === undefined ? [] : [ownCheck(`${name}_family`, oneOf(type, family))]),
    // SAFETY: its columns are `table`'s own, so it fits that table's constraints.
    foreignKey as unknown as Constraint.ForeignKey<never>,
  ];
};

/**
 * The constraints of each typed reference among the fields, named after its
 * column without `_id`:
 *
 * - `<table>_<column>_fk`, a foreign key from the id and the type together;
 * - `<table>_<column>_family`, a CHECK that the type is one `family` allows;
 * - `<table>_<column>_null_pair`, when it may be NULL, a CHECK that the id and
 *   the type are NULL together. A foreign key ignores a pair that is half NULL.
 *
 * The referenced table needs a unique constraint over the two columns.
 *
 *     Table.make("links", columns(Link.fields), (t) => [
 *       ...Derive.checks(Link.fields)(t),
 *       ...Derive.typedReferences(Link.fields, { resolveReference: references.resolve })(t),
 *     ]);
 */
export const typedReferences =
  (fields: Schema.Struct.Fields, options: TypedReferencesOptions): TypedReferences =>
  (table) => {
    const annotations: Annotations = Annotation.fieldColumns(fields);
    return Array.flatMap(Record.toEntries(annotations), ([key, meta]) =>
      meta.references?.typed === undefined
        ? []
        : constraintsOf(table, key, meta, meta.references, meta.references.typed, options),
    );
  };
