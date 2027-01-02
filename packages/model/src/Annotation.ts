/**
 * Annotations that let an Effect Schema's field say which database column it
 * backs. This module imports nothing from the ORM, so a models package shared
 * with a browser can use it; `Derive` turns the annotations into a table.
 *
 *     const dbColumn = Annotation.dbColumnFor<"text" | "integer" | "uuid">();
 *
 *     const Article = Schema.Struct({
 *       title: dbColumn(Schema.NonEmptyString, { column: "title", kind: "text", notNull: true }),
 *       words: dbColumn(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), {
 *         column: "word_count",
 *         kind: "integer",
 *         notNull: true,
 *         default: 0,
 *       }),
 *     });
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Bounds from "./internal/bounds.ts";
import { members } from "./internal/members.ts";

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/** What a foreign key does when the referenced row is deleted or its key updated. */
export type ReferentialAction = "cascade" | "restrict" | "no action" | "set null" | "set default";

/** The column a foreign key points at, by SQL name, since the annotation can't hold the table. */
export interface DbColumnReference<Kind extends string = string> {
  /** The referenced table's SQL name. */
  readonly table: string;
  /** The referenced column's SQL name. */
  readonly column: string;
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
  /** Set when the row may be any of several types, and its type is stored beside its id. */
  readonly typed?: TypedReference<Kind>;
}

/**
 * The second half of a foreign key that covers a row's id and its type, such
 * as `(subject_id, subject_type)` to `node (id, type)`. The type's column is
 * named after the id's: `subjectId` is stored with `subjectType`, and
 * `subject_id` with `subject_type`. `Derive.columnsWith` makes that column,
 * and `Derive.typedReferences` the constraints.
 */
export interface TypedReference<Kind extends string = string> {
  /** The SQL name of the referenced table's type column. */
  readonly column: string;
  /** Which builder makes the type's column. */
  readonly kind: Kind;
  /**
   * The types allowed. A function when they are known only once every model
   * has loaded. Without it, any type the referenced table holds.
   */
  readonly family?: ReadonlyArray<string> | (() => ReadonlyArray<string>);
}

/**
 * What a field says about the column it backs. `Kind` is the application's own
 * set of column kinds, and `Generated` what it says of a generated column.
 */
export interface DbColumn<Kind extends string = string, Generated = unknown> {
  /** The column's SQL name (`published_at`). */
  readonly column: string;
  /** Which of the builders given to `Derive.columnsWith` makes the column. */
  readonly kind: Kind;
  readonly notNull: boolean;
  /** The SQL `DEFAULT`, encoded by the column's codec. */
  readonly default?: boolean | number | string;
  readonly references?: DbColumnReference<Kind>;
  /** Names the CHECK `Derive.checks` makes, in place of `<table>_<column>_<suffix>`. */
  readonly checkName?: string;
  /** `false` leaves the column out of `Derive.checks`, where its CHECK is written by hand. */
  readonly check?: false;
  /**
   * Set for a column the database computes: plain data that
   * `Derive.columnsWith`'s `generate` option turns into the expression.
   */
  readonly generated?: Generated;
}

/** The annotation key `dbColumn` writes. */
export const DB_COLUMN_KEY = "effect-orm-model/dbColumn";

declare const DbColumnTypeId: unique symbol;

/**
 * A schema annotated with `M`. The type carries the metadata, which Schema's
 * own annotations lose, so that the derived columns are typed. There is no
 * such property at run time.
 */
export type Annotated<S extends Schema.Top, M extends DbColumn> = S & {
  readonly [DbColumnTypeId]: M;
};

/** The metadata of an annotated schema, or `never`. */
export type DbColumnOf<S> = S extends { readonly [DbColumnTypeId]: infer M extends DbColumn }
  ? M
  : never;

/**
 * `dbColumn` for one set of column kinds, so that an annotation naming any
 * other is a type error:
 *
 *     const dbColumn = Annotation.dbColumnFor<"text" | "integer">();
 *
 * A second type names what `generated` may hold, such as
 * `{ readonly lowerOf: string }`. Without it, no column may be generated.
 */
export const dbColumnFor =
  <Kind extends string, Generated = never>() =>
  <S extends Schema.Top, const M extends DbColumn<Kind, Generated>>(
    schema: S,
    meta: M,
  ): Annotated<S, M> =>
    // SAFETY: the added property is type-only, and `meta` is the annotation just attached.
    schema.annotate({ [DB_COLUMN_KEY]: meta }) as unknown as Annotated<S, M>;

/**
 * Annotate a schema with the column it backs. Annotate last: a later
 * `.check(...)`, `.annotate(...)` or brand gives a schema whose type no longer
 * carries the column. Wrapping it in `Schema.optionalKey`, `optional`,
 * `NullOr`, `UndefinedOr` or `OptionFromNullOr` keeps it.
 */
export const dbColumn: <S extends Schema.Top, const M extends DbColumn>(
  schema: S,
  meta: M,
) => Annotated<S, M> = dbColumnFor<string, unknown>();

const isDbColumn = (value: unknown): value is DbColumn =>
  Predicate.isObject(value) &&
  Predicate.isString(value["column"]) &&
  Predicate.isString(value["kind"]) &&
  Predicate.isBoolean(value["notNull"]);

/** A schema's own column annotation. `fieldColumns` also looks inside wrappers. */
export const readDbColumn = (schema: Schema.Constraint): Option.Option<DbColumn> =>
  Option.liftPredicate(Schema.resolveAnnotations(schema)?.[DB_COLUMN_KEY], isDbColumn);

// ---------------------------------------------------------------------------
// Struct fields
// ---------------------------------------------------------------------------

/** The schema a wrapper `dbColumn` lists holds, or `never` for any other. */
type Unwrapped<S> = S extends
  | Schema.optional<infer Inner>
  | Schema.optionalKey<infer Inner>
  | Schema.OptionFromNullOr<infer Inner>
  | Schema.NullOr<infer Inner>
  | Schema.UndefinedOr<infer Inner>
  ? Inner
  : never;

/**
 * The metadata of a field, through the wrappers `dbColumn` lists, or `never`.
 * It looks inside at most four, as an open-ended search never ends for a
 * schema whose type isn't known yet.
 */
export type UnwrapColumn<S, Depth extends ReadonlyArray<unknown> = []> = [DbColumnOf<S>] extends [
  never,
]
  ? Depth["length"] extends 4
    ? never
    : [Unwrapped<S>] extends [never]
      ? never
      : UnwrapColumn<Unwrapped<S>, [...Depth, unknown]>
  : DbColumnOf<S>;

/** The metadata of a struct's annotated fields, by field. The others are left out. */
export type FieldColumns<F> = {
  readonly [K in keyof F as [UnwrapColumn<F[K]>] extends [never] ? never : K]: UnwrapColumn<F[K]>;
};

/** The schema a wrapper holds: `.schema`, a union's one value member, or that of `OptionFromNullOr`'s `.from`. */
const unwrap = (schema: Schema.Constraint): Option.Option<Schema.Constraint> => {
  if (Predicate.hasProperty(schema, "schema") && Schema.isSchema(schema.schema))
    return Option.some(schema.schema);
  if (Predicate.hasProperty(schema, "members") && Array.isArray(schema.members)) {
    const values = Array.filter(
      Array.filter(schema.members, Schema.isSchema),
      ({ ast }) => !SchemaAST.isNull(ast) && !SchemaAST.isUndefined(ast),
    );
    return values.length === 1 ? Array.head(values) : Option.none();
  }
  return Predicate.hasProperty(schema, "from") &&
    Schema.isSchema(schema.from) &&
    SchemaAST.isDeclaration(schema.ast) &&
    SchemaAST.isUnion(schema.from.ast) &&
    schema.from.ast.types.some(SchemaAST.isNull)
    ? Option.some(schema.from)
    : Option.none();
};

/** The annotated schema at or inside a field: the one whose checks describe the column. */
const annotatedSchema = (field: Schema.Constraint): Option.Option<Schema.Constraint> =>
  Option.isSome(readDbColumn(field))
    ? Option.some(field)
    : Option.flatMap(unwrap(field), annotatedSchema);

/**
 * The metadata of a struct's annotated fields, by field. Any fields do: a
 * `Schema.Struct`'s or `Schema.Class`'s `fields`, or an `effect-jsonapi`
 * resource's `Resource.attributes(resource)`.
 */
export const fieldColumns = <F extends Schema.Struct.Fields>(fields: F): FieldColumns<F> =>
  // SAFETY: `FieldColumns` keeps the fields, and reads the metadata, that this does.
  Record.getSomes(
    Record.map(fields, (field) => Option.flatMap(annotatedSchema(field), readDbColumn)),
  ) as unknown as FieldColumns<F>;

/**
 * The SQL name a field is stored under: its annotation's, or its key. What
 * effect-domain's `VersionTree.define` takes as its `columnName` option, to
 * check a tree of annotated fields.
 */
export const columnName = (key: string, field: Schema.Constraint): string =>
  Option.match(Option.flatMap(annotatedSchema(field), readDbColumn), {
    onNone: () => key,
    onSome: ({ column }) => column,
  });

// ---------------------------------------------------------------------------
// Allowed values
// ---------------------------------------------------------------------------

export type { NumericBounds } from "./internal/bounds.ts";

/**
 * The numeric range a schema's checks allow: those on the schema, and on the
 * value inside `NullOr` or `OptionFromNullOr`. None when it has no such
 * checks. `Schema.Int` alone has none.
 */
export const numericBounds: (schema: Schema.Constraint) => Option.Option<Bounds.NumericBounds> =
  Bounds.numericBounds;

const literalsOf = (ast: SchemaAST.AST): Option.Option<ReadonlyArray<string | number>> => {
  if (SchemaAST.isLiteral(ast))
    return Predicate.isString(ast.literal) || Predicate.isNumber(ast.literal)
      ? Option.some([ast.literal])
      : Option.none();
  const inner = members(ast);
  return Array.isReadonlyArrayNonEmpty(inner)
    ? Option.map(Option.all(Array.map(inner, literalsOf)), (all) => Array.dedupe(all.flat()))
    : Option.none();
};

/**
 * The values of a schema of string or number literals, `null` aside. None for
 * any other schema.
 */
export const literalValues = (
  schema: Schema.Constraint,
): Option.Option<ReadonlyArray<string | number>> => literalsOf(schema.ast);

/** What a column may hold beyond its SQL type: one of some literals, or a number in a range. */
export type Allowed =
  | { readonly _tag: "Literals"; readonly values: ReadonlyArray<string | number> }
  | { readonly _tag: "Bounds"; readonly bounds: Bounds.NumericBounds };

/** An annotated field whose schema narrows what its column may hold. */
export interface RestrictedColumn {
  readonly column: DbColumn;
  readonly allowed: Allowed;
}

const allowedBy = (schema: Schema.Constraint): Option.Option<Allowed> =>
  Option.orElse(
    Option.map(literalValues(schema), (values): Allowed => ({ _tag: "Literals", values })),
    () => Option.map(numericBounds(schema), (bounds): Allowed => ({ _tag: "Bounds", bounds })),
  );

/** The annotated fields whose schemas are literals or carry numeric bounds, by field. */
export const fieldRestrictions = (
  fields: Schema.Struct.Fields,
): Readonly<Record<string, RestrictedColumn>> =>
  Record.getSomes(
    Record.map(fields, (field) =>
      Option.flatMap(annotatedSchema(field), (schema) =>
        Option.all({ column: readDbColumn(schema), allowed: allowedBy(schema) }),
      ),
    ),
  );

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** What a model says about the table it backs. An application may add keys of its own. */
export interface DbTable {
  /** The table's SQL name. */
  readonly name: string;
}

declare const DbTableTypeId: unique symbol;

/** A model annotated with the table it backs. The property is type-only. */
export type TableAnnotated<T extends object, M extends DbTable> = T & {
  readonly [DbTableTypeId]: M;
};

/** The metadata of an annotated model, or `never`. */
export type DbTableOf<T> = T extends { readonly [DbTableTypeId]: infer M extends DbTable }
  ? M
  : never;

const DB_TABLE_KEY: unique symbol = Symbol.for("effect-orm-model/dbTable");

/**
 * `dbTable` for an application's own metadata, so that an annotation missing
 * a key is a type error:
 *
 *     const dbTable = Annotation.dbTableFor<Annotation.DbTable & { level: "work" | "agent" }>();
 */
export const dbTableFor =
  <Meta extends DbTable>() =>
  <T extends object, const M extends Meta>(target: T, meta: M): TableAnnotated<T, M> => {
    Object.defineProperty(target, DB_TABLE_KEY, { value: meta, enumerable: false });
    // SAFETY: the added property is type-only, and `meta` was just attached.
    return target as TableAnnotated<T, M>;
  };

/**
 * Annotate a model with the table it backs: a schema, or any object built
 * around one. It marks `target` itself and returns it, where a schema's
 * `.annotate` would return a copy without the properties added to it.
 */
export const dbTable: <T extends object, const M extends DbTable>(
  target: T,
  meta: M,
) => TableAnnotated<T, M> = dbTableFor<DbTable>();

const isDbTable = (value: unknown): value is DbTable =>
  Predicate.isObject(value) && Predicate.isString(value["name"]);

/** A model's table annotation. */
export const readDbTable = <T extends object>(target: T): Option.Option<DbTable> =>
  DB_TABLE_KEY in target ? Option.liftPredicate(target[DB_TABLE_KEY], isDbTable) : Option.none();
