/**
 * How a type's declared fields and an instance's locales meet the columns of
 * its leaf: a value goes in as it is (a column's type is the field's), an
 * absent optional field as `NULL`, and a localised leaf's keyed level holds a
 * row per locale.
 */
import * as Locale from "@thomasfosterau/effect-domain/Locale";
import type { Row } from "@thomasfosterau/effect-orm/internal/row";
import type * as Type from "@thomasfosterau/effect-domain/Type";
import * as Table from "@thomasfosterau/effect-orm/Table";
import * as Array from "effect/Array";
import { cast } from "effect/Function";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { type AnyTables, type Tree, VersionTreeError } from "../VersionTree.ts";

/** Column values, keyed by field. */
export type { Row };

/** A keyed level's rows, by key. */
export type KeyedRows = Readonly<globalThis.Record<string, Row>>;

/** The key of a localised leaf's keyed level: a row per locale of each version. */
export const LOCALE_KEY = "locale";

/**
 * The keyed column naming the translatable fields a locale carries: it tells
 * one carried empty, which is `NULL` too, from one the locale lacks. `NULL`
 * in a row written before the column existed.
 */
export const CARRIED_FIELD = "localeFields";

/** The keyed column holding translatable field `field` in one locale. */
export const translationField = (field: string): string => `${field}InLocale`;

/** Whether a field may be absent, so a `NULL` column reads back as no key. */
export const isOptional = (field: Schema.Constraint): boolean => SchemaAST.isOptional(field.ast);

/** Whether a field's own value is an `Option`, which a nullable column holds unwrapped. */
export const holdsOption = (field: Schema.Constraint): boolean => {
  const accepts = Schema.is(field);
  return accepts(Option.none()) && !accepts(null);
};

/** One declared field and the column it is stored in. */
interface Bound {
  readonly field: string;
  readonly schema: Schema.Constraint;
  /** Whether the column is on a stable table, written once. */
  readonly stable: boolean;
  /** Whether the column reads as an `Option`: a nullable one, or a fact. */
  readonly nullable: boolean;
}

/** A type bound to its leaf. */
export interface Binding {
  /** The leaf's name in the tree. */
  readonly leaf: string;
  readonly type: Type.Any;
  readonly fields: ReadonlyArray<Bound>;
  /** Whether the leaf's keyed level has `CARRIED_FIELD`; a tree of your own may not. */
  readonly recordsCarried: boolean;
}

/** Refuse a declaration. */
export const fail = (message: string): never => {
  throw new VersionTreeError({ message });
};

const columnIn = (table: Table.AnyTable, key: string) => Record.get(Table.getColumns(table), key);

/** Bind `type` to `leaf`: every declared field must have a column on the leaf's path. */
export const bind = <S>(
  tree: Tree<S>,
  tables: AnyTables,
  type: Type.Any,
  leaf: string,
): Binding => {
  const level = tree.levels.find((candidate) => candidate.name === leaf);
  if (level === undefined || !level.isLeaf) {
    return fail(`type "${type.name}" is stored at "${leaf}", which is not a leaf of the tree`);
  }
  const path = [...level.ancestors, leaf];
  const find = (field: string, schema: Schema.Constraint): Option.Option<Bound> =>
    Array.findFirst(path, (name) => {
      const own = tables.levels[name];
      if (own === undefined) return Option.none<Bound>();
      return Option.firstSomeOf([
        Option.map(columnIn(own.version, field), (column) => ({
          field,
          schema,
          stable: false,
          nullable: !column.config.notNull,
        })),
        Option.map(columnIn(own.stable, field), (column) => ({
          field,
          schema,
          stable: true,
          nullable: !column.config.notNull,
        })),
        Option.map(Option.fromUndefinedOr(tables.facts[name]?.[field]), () => ({
          field,
          schema,
          stable: false,
          nullable: true,
        })),
      ]);
    });
  return {
    leaf,
    type,
    recordsCarried: Option.exists(Option.fromUndefinedOr(tables.keyed[leaf]), (keyed) =>
      Option.isSome(columnIn(keyed, CARRIED_FIELD)),
    ),
    fields: Array.map(Record.toEntries(type.fields), ([field, schema]) =>
      Option.getOrElse(find(field, schema), () =>
        fail(`field "${field}" of type "${type.name}" has no column on the path to leaf "${leaf}"`),
      ),
    ),
  };
};

/** `row`'s value for a nullable column: an absent field and `None` are `NULL`. */
const nullableIn = (row: Row, field: string, schema: Schema.Constraint): Option.Option<unknown> => {
  const value = row[field];
  return holdsOption(schema) && Option.isOption(value) ? value : Option.fromNullishOr(value);
};

/** An instance's values, split between the stable tables and the version. */
interface Columns {
  readonly stable: Row;
  readonly state: Row;
}

/** `values` as the columns take them. */
export const toColumns = ({ fields }: Binding, values: Row): Columns => {
  const [stable, state] = Array.partition(fields, (bound) =>
    bound.stable ? Result.succeed(bound) : Result.fail(bound),
  );
  const row = (bounds: ReadonlyArray<Bound>): Row =>
    Record.fromEntries(
      Array.map(bounds, ({ field, schema, nullable }) => [
        field,
        nullable ? nullableIn(values, field, schema) : values[field],
      ]),
    );
  return { stable: row(stable), state: row(state) };
};

const encoder = (schema: Schema.Constraint) =>
  // SAFETY: a stored type's fields are plain data schemas, which encode without services.
  Schema.encodeUnknownOption(cast<Schema.Constraint, Schema.Codec<unknown>>(schema));

/**
 * The declared fields `row` holds, encoded as an aggregate's `stored` schema
 * decodes them; a `NULL` optional field is an absent key. A value its field no
 * longer accepts goes through as it is, for `stored` to upgrade or refuse.
 */
export const toFields = ({ fields }: Binding, row: Row): Row =>
  Record.fromEntries(
    Array.flatMap(
      fields,
      ({ field, schema, nullable }): ReadonlyArray<readonly [string, unknown]> => {
        const stored = row[field];
        const unwrapped = nullable && Option.isOption(stored) && !holdsOption(schema);
        const value = unwrapped ? Option.getOrNull(stored) : stored;
        const absent = nullable && Option.isOption(stored) && Option.isNone(stored);
        if (absent && isOptional(schema)) return [];
        return [[field, Option.getOrElse(encoder(schema)(value), () => value)]];
      },
    ),
  );

/** One locale's row of the keyed level. */
const localeRow = (
  { type, recordsCarried }: Binding,
  facet: Pick<Locale.Facet, "fields" | "revision" | "lineage">,
  base: boolean,
) => ({
  ...Record.fromEntries(
    Array.map(Locale.translatable(type), (field) => [
      translationField(field),
      Option.flatMap(Record.get(type.fields, field), (schema) =>
        nullableIn(facet.fields, field, schema),
      ),
    ]),
  ),
  ...(recordsCarried && {
    [CARRIED_FIELD]: base
      ? Option.none()
      : Option.some(
          Array.filter(Locale.translatable(type), (field) => facet.fields[field] !== undefined),
        ),
  }),
  localeBase: base,
  localeRevision: facet.revision,
  localeLineage: facet.lineage,
});

/**
 * The keyed level of `instance`: its base locale's row (whose text is in the
 * declared fields) and a row per facet; `{}` when no locale has been written.
 */
export const toLocales = (binding: Binding, instance: Type.Instance<Type.Any>): KeyedRows =>
  Option.match(Option.fromNullishOr(instance.localisation), {
    onNone: () => ({}),
    onSome: ({ base, revision, facets }) => ({
      ...Record.map(facets, (facet) => localeRow(binding, facet, false)),
      [base]: localeRow(binding, { fields: {}, revision, lineage: Option.none() }, true),
    }),
  });

/** Whether a locale's row names `field` among the fields it carries. */
const carries = (row: Row, field: string): boolean => {
  const carried = row[CARRIED_FIELD];
  return (
    Option.isOption(carried) &&
    Option.exists(carried, (fields) => Array.isArray(fields) && Array.contains(fields, field))
  );
};

/**
 * The `localisation` a keyed level holds, as `stored` decodes it; none for an
 * empty level. A translation the base locale has to answer for is left out.
 */
export const fromLocales = ({ type }: Binding, level: KeyedRows): Option.Option<Row> => {
  const rows = Record.toEntries(level);
  return Option.map(
    Array.findFirst(rows, ([, row]) => row["localeBase"] === true),
    ([base, baseRow]) => ({
      base,
      revision: baseRow["localeRevision"],
      facets: Record.fromEntries(
        Array.map(
          Array.filter(rows, ([tag]) => tag !== base),
          ([tag, row]) => [
            tag,
            {
              fields: Record.fromEntries(
                Array.flatMap(Locale.translatable(type), (field) => {
                  const value = row[translationField(field)];
                  if (!Option.isOption(value)) return [];
                  if (Option.isNone(value) && !carries(row, field)) return [];
                  const wrapped = Option.exists(Record.get(type.fields, field), holdsOption);
                  return [[field, wrapped ? value : Option.getOrNull(value)] as const];
                }),
              ),
              revision: row["localeRevision"],
              lineage: row["localeLineage"],
            },
          ],
        ),
      ),
    }),
  );
};
