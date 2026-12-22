/**
 * The tree and tables of one effect-domain aggregate: a leaf level per type,
 * under its supertype, with a column per field the type adds. An
 * `InstanceRepository` stores the aggregate's instances in them.
 *
 *     const works = OntologyTree.make(Works, { tables: { schema: catalogue } })
 *     const app = Database.make("app", catalogue, VersionTree.group(works.tables))
 *     const WorksLive = InstanceRepository.layer(Works, { ...works, client: Db })
 *
 * A type's leaf is its name in snake_case, which names its tables and views:
 * `BlogPost` is stored in `blog_post` and `blog_post_version`.
 *
 * A column's type comes from its field's schema, as `Pg.Column.fromSchema`
 * infers it, with dates and times always `timestamptz`; `columns` replaces
 * one, where a foreign key or a type without a column needs it. Write-once
 * fields go on the stable tables, everything else on the version tables, and
 * a type with translatable fields gets a keyed `locale` level.
 */
import * as FieldRole from "@thomasfosterau/effect-domain/FieldRole";
import * as Locale from "@thomasfosterau/effect-domain/Locale";
import * as OpenStatement from "@thomasfosterau/effect-domain/OpenStatement";
import type * as Type from "@thomasfosterau/effect-domain/Type";
import { type AnyCodec, type AnyColumnBuilder, snakeCase } from "@thomasfosterau/effect-orm/Column";
import * as Column from "@thomasfosterau/effect-orm-pg/Column";
import type { PgSchema } from "@thomasfosterau/effect-orm-pg/PgSchema";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import { holdsOption, isOptional, LOCALE_KEY, translationField } from "./internal/binding.ts";
import * as VersionTree from "./VersionTree.ts";

export { LOCALE_KEY, translationField };

/** The key of the root level's column holding an instance's open statements. */
export const STATEMENTS_FIELD = "openStatements";

/** The aggregate a tree is derived for: `Aggregate.forRoot`'s root and the types it covers. */
export interface Rooted {
  readonly root: Type.Any;
  readonly members: ReadonlyArray<Type.Any>;
}

/** What `make` takes beyond the aggregate. */
export interface Options {
  /** Columns that replace the inferred ones, by type then field. */
  readonly columns?: Readonly<Record<string, Readonly<Record<string, AnyColumnBuilder>>>>;
  /**
   * The supertype a type's level sits under, by type, for a type with several
   * in the aggregate; its first when absent. An instance is refined only down
   * its own path, so choose the supertype instances are refined from.
   */
  readonly parents?: Readonly<Record<string, string>>;
  /** `VersionTree.tables`' configuration: names, extra columns and constraints, `levels` by type. */
  readonly tables?: {
    readonly schema?: PgSchema;
    readonly root?: VersionTree.RootConfig<
      VersionTree.Columns,
      VersionTree.Columns,
      string,
      string,
      string,
      AnyColumnBuilder
    >;
    readonly levels?: Readonly<Record<string, VersionTree.LevelHooks>>;
  };
}

/** A derived tree's declaration: level names are run-time values. */
export type OntologySpec = Readonly<Record<string, VersionTree.LevelSpec>>;

/** A tree and the tables derived from it. */
export interface Derived {
  readonly tree: VersionTree.Tree<OntologySpec>;
  readonly tables: VersionTree.AnyTables;
  /** Each type's leaf, by the type's name. */
  readonly leaves: Readonly<Record<string, string>>;
}

/** The root version table's columns holding a change's details (`History.Details`). */
export const detailColumns = (): VersionTree.Columns => ({
  note: Column.text().nullable(),
  minor: Column.boolean().default(false),
  proposedBy: Column.text().named("proposed_by").nullable(),
});

const named = (key: string, column: AnyColumnBuilder): AnyColumnBuilder =>
  column.config.name === undefined ? column.named(snakeCase(key)) : column;

const probe = DateTime.makeUnsafe(0);

/** The column of a field's present values: its key's optionality is the caller's. */
const present = (field: Schema.Constraint): AnyColumnBuilder => {
  // `optionalKey` keeps the schema it wraps.
  const schema = P.hasProperty(field, "schema") && isOptional(field) ? field.schema : field;
  // SAFETY: a field's schema, or the one its optional key wraps, is a schema.
  const codec = Fn.cast<unknown, AnyCodec>(schema);
  const accepts = Schema.is(codec);
  const nullable = accepts(null);
  if (accepts(probe) && !nullable) return Column.timestamp();
  if (accepts(Option.some(probe))) return Column.timestamp().nullable();
  // SAFETY: `fromSchema` makes a column or throws; only its type can't tell, for an erased codec.
  return Fn.cast<object, AnyColumnBuilder>(Column.fromSchema(codec));
};

const columnOf = (field: Schema.Constraint): AnyColumnBuilder => {
  const column = present(field);
  return isOptional(field) && !holdsOption(field) ? column.nullable() : column;
};

const actorOf = (column: string | AnyColumnBuilder = "actor"): AnyColumnBuilder =>
  P.isString(column) ? Column.text().named(column).nullable() : column;

/** The keyed columns of `type`'s translatable fields. */
const translations = (type: Type.Any): VersionTree.Columns =>
  R.fromEntries(
    Arr.map(Locale.translatable(type), (key) => {
      const column = Option.match(R.get(type.fields, key), {
        onNone: () => Column.text(),
        onSome: columnOf,
      });
      return [translationField(key), named(translationField(key), column.nullable())];
    }),
  );

const leafOf = ({ name }: Type.Any): string => snakeCase(name);
const leafEntry = (type: Type.Any): readonly [string, string] => [type.name, leafOf(type)];

/**
 * Derive the tree and tables of `aggregate`. Every level is refinable, so an
 * instance can become a more specific type; the root version table carries
 * each change's details. Throws effect-domain's `DeclarationError`, or
 * effect-orm's for a field whose column can't be inferred.
 */
export const make = (aggregate: Rooted, options: Options = {}): Derived => {
  const leaves = R.fromEntries(Arr.map(aggregate.members, leafEntry));
  if (Arr.dedupe(R.values(leaves)).length < aggregate.members.length) {
    throw new VersionTree.VersionTreeError({
      message: `two of the types ${R.keys(leaves).join(", ")} have one name in snake_case`,
    });
  }
  const parentOf = (type: Type.Any): Option.Option<Type.Any> => {
    const within = Arr.filter(type.supertypes, ({ name }) =>
      Arr.some(aggregate.members, (member) => member.name === name),
    );
    const chosen = options.parents?.[type.name];
    if (chosen === undefined) return Arr.head(within);
    const found = Arr.findFirst(within, ({ name }) => name === chosen);
    if (Option.isNone(found)) {
      throw new VersionTree.VersionTreeError({
        message: `"${chosen}" is not a supertype of "${type.name}" in the aggregate`,
      });
    }
    return found;
  };
  /** The columns of the fields `type` has and its parent lacks. */
  const added = (type: Type.Any, stable: boolean): VersionTree.Columns => {
    const inherited = Option.match(parentOf(type), {
      onNone: () => [],
      onSome: ({ fields }) => R.keys(fields),
    });
    return R.map(
      R.filter(
        type.fields,
        (field, key) =>
          !Arr.contains(inherited, key) && FieldRole.has(field, "writeOnce") === stable,
      ),
      (field, key) => named(key, options.columns?.[type.name]?.[key] ?? columnOf(field)),
    );
  };
  const spec: OntologySpec = R.fromEntries(
    Arr.map(aggregate.members, (type) => {
      const parent = parentOf(type);
      const level: VersionTree.LevelSpec = {
        ...(Option.isSome(parent) && { parent: leafOf(parent.value) }),
        leaf: {
          ...added(type, false),
          ...(Option.isNone(parent) && {
            [STATEMENTS_FIELD]: Column.jsonb(OpenStatement.Statements)
              .named("open_statements")
              .nullable(),
          }),
        },
        ...(Arr.isReadonlyArrayNonEmpty(Locale.translatable(type)) && {
          keyed: {
            name: LOCALE_KEY,
            columns: {
              ...translations(type),
              localeBase: Column.boolean().named("locale_base"),
              localeRevision: Column.integer().named("locale_revision"),
              localeLineage: Column.jsonb(Locale.Lineage).named("locale_lineage").nullable(),
            },
          },
        }),
      };
      return [leafOf(type), level] as const;
    }),
  );
  const tree = VersionTree.define(spec);
  const { schema, root, levels } = options.tables ?? {};
  const tables = VersionTree.tables(tree, {
    ...(schema !== undefined && { schema }),
    root: {
      ...root,
      actorColumn: actorOf(root?.actorColumn),
      versionColumns: { ...detailColumns(), ...root?.versionColumns },
    },
    levels: R.fromEntries(
      Arr.map(aggregate.members, (type) => {
        const hooks = levels?.[type.name];
        return [
          leafOf(type),
          {
            ...hooks,
            refinable: true,
            stableColumns: { ...added(type, true), ...hooks?.stableColumns },
          },
        ];
      }),
    ),
  });
  return { tree, tables, leaves };
};
