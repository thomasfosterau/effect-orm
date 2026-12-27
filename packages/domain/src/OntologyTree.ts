/**
 * The tree and tables of one effect-domain aggregate: a leaf level per type,
 * under its supertype, with a column per field the type adds. An
 * `InstanceRepository` stores the aggregate's instances in them.
 *
 *     const works = OntologyTree.make(Works, { tables: { schema: catalogue } })
 *     const views = OntologyTree.views(works, { schema: catalogue })
 *     const app = Database.make("app", catalogue, VersionTree.group(works.tables, views))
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
import type * as Table from "@thomasfosterau/effect-orm/Table";
import type { View } from "@thomasfosterau/effect-orm/View";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import { cast } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  CARRIED_FIELD,
  fail,
  holdsOption,
  isOptional,
  LOCALE_KEY,
  translationField,
} from "./internal/binding.ts";
import * as VersionTree from "./VersionTree.ts";

export { LOCALE_KEY, translationField };

/** The key of the root level's column holding an instance's open statements. */
export const STATEMENTS_FIELD = "openStatements";

/** The aggregate a tree is derived for: `Aggregate.forRoot`'s root and the types it covers. */
export interface Rooted<Members extends Type.Any = Type.Any> {
  readonly root: Type.Any;
  readonly members: ReadonlyArray<Members>;
}

/** What `make` takes beyond the aggregate. */
export interface Options {
  /** Columns that replace the inferred ones, by type then field. */
  readonly columns?: Readonly<
    globalThis.Record<string, Readonly<globalThis.Record<string, AnyColumnBuilder>>>
  >;
  /**
   * The supertype a type's level sits under, by type, for a type with several
   * in the aggregate; its first when absent. An instance is refined only down
   * its own path, so choose the supertype instances are refined from.
   */
  readonly parents?: Readonly<globalThis.Record<string, string>>;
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
    readonly levels?: Readonly<globalThis.Record<string, VersionTree.LevelHooks>>;
  };
}

/** A derived tree's declaration: level names are run-time values. */
export type OntologySpec = Readonly<globalThis.Record<string, VersionTree.LevelSpec>>;

/** A tree and the tables derived from it. */
export interface Derived<Members extends Type.Any = Type.Any> {
  readonly tree: VersionTree.Tree<OntologySpec>;
  readonly tables: VersionTree.AnyTables;
  /** Each type's leaf, by the type's name. */
  readonly leaves: Readonly<globalThis.Record<string, string>>;
  /** The types the tree was derived from. */
  readonly members: ReadonlyArray<Members>;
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
  const schema = Predicate.hasProperty(field, "schema") && isOptional(field) ? field.schema : field;
  // SAFETY: a field's schema, or the one its optional key wraps, is a schema.
  const codec = cast<unknown, AnyCodec>(schema);
  const accepts = Schema.is(codec);
  const nullable = accepts(null);
  if (accepts(probe) && !nullable) return Column.timestamp();
  if (accepts(Option.some(probe))) return Column.timestamp().nullable();
  // SAFETY: `fromSchema` makes a column or throws; only its type can't tell, for an erased codec.
  return cast<object, AnyColumnBuilder>(Column.fromSchema(codec));
};

const columnOf = (field: Schema.Constraint): AnyColumnBuilder => {
  const column = present(field);
  return isOptional(field) && !holdsOption(field) ? column.nullable() : column;
};

const actorOf = (column: string | AnyColumnBuilder = "actor"): AnyColumnBuilder =>
  Predicate.isString(column) ? Column.text().named(column).nullable() : column;

/** The keyed columns of `type`'s translatable fields. */
const translations = (type: Type.Any): VersionTree.Columns =>
  Record.fromEntries(
    Array.map(Locale.translatable(type), (key) => {
      const column = Option.match(Record.get(type.fields, key), {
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
export const make = <Members extends Type.Any>(
  aggregate: Rooted<Members>,
  options: Options = {},
): Derived<Members> => {
  const leaves = Record.fromEntries(Array.map(aggregate.members, leafEntry));
  if (Array.dedupe(Record.values(leaves)).length < aggregate.members.length) {
    throw new VersionTree.VersionTreeError({
      message: `two of the types ${Record.keys(leaves).join(", ")} have one name in snake_case`,
    });
  }
  const parentOf = (type: Type.Any): Option.Option<Type.Any> => {
    const within = Array.filter(type.supertypes, ({ name }) =>
      Array.some(aggregate.members, (member) => member.name === name),
    );
    const chosen = options.parents?.[type.name];
    if (chosen === undefined) return Array.head(within);
    const found = Array.findFirst(within, ({ name }) => name === chosen);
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
      onSome: ({ fields }) => Record.keys(fields),
    });
    return Record.map(
      Record.filter(
        type.fields,
        (field, key) =>
          !Array.contains(inherited, key) && FieldRole.has(field, "writeOnce") === stable,
      ),
      (field, key) => named(key, options.columns?.[type.name]?.[key] ?? columnOf(field)),
    );
  };
  const spec: OntologySpec = Record.fromEntries(
    Array.map(aggregate.members, (type) => {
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
        ...(Array.isReadonlyArrayNonEmpty(Locale.translatable(type)) && {
          keyed: {
            name: LOCALE_KEY,
            columns: {
              ...translations(type),
              [CARRIED_FIELD]: Column.text().array().named("locale_fields").nullable(),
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
    levels: Record.fromEntries(
      Array.map(aggregate.members, (type) => {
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
  return { tree, tables, leaves, members: aggregate.members };
};

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

// prettier-ignore
type Upper = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K" | "L" | "M" | "N" | "O" | "P" | "Q" | "R" | "S" | "T" | "U" | "V" | "W" | "X" | "Y" | "Z";
type Lower = Lowercase<Upper>;

/** Whether `snakeCase` puts `_` before an upper-case letter between `Before` and `After`. */
type Breaks<Before extends string, After extends string> = Before extends Lower | `${number}`
  ? true
  : Before extends Upper
    ? After extends `${Lower}${string}`
      ? true
      : false
    : false;

type Snake<
  Rest extends string,
  Before extends string = "",
  Out extends string = "",
> = Rest extends `${infer C}${infer After}`
  ? Snake<
      After,
      C,
      `${Out}${C extends Upper ? (Breaks<Before, After> extends true ? "_" : "") : ""}${Lowercase<C>}`
    >
  : Out;

/** The leaf of the type named `Name`: its name in snake_case, which names its tables and views. */
export type LeafOf<Name extends string> = string extends Name ? string : Snake<Name>;

type Simplify<A> = { [K in keyof A]: A[K] } & {};
type Named<Members extends Type.Any, Name> = Extract<Members, { readonly name: Name }>;

/** What a column of a field's values reads as: an `Option` where the column is nullable. */
type Read<A> =
  Exclude<A, undefined> extends Option.Option<unknown>
    ? Exclude<A, undefined>
    : null extends A
      ? Option.Option<NonNullable<A>>
      : undefined extends A
        ? Option.Option<NonNullable<A>>
        : A;

type FieldsRow<Fields> = { readonly [K in keyof Fields]-?: Read<Fields[K]> };

/**
 * A row of a type's view: the head, its declared fields, its open statements
 * and the timestamps. A field that may be absent or empty is an `Option`.
 * Columns that `make`'s `tables` option adds are in the view, not in its type.
 */
export type InstanceRow<T extends Type.Any> = Simplify<
  VersionTree.HeadRow &
    FieldsRow<Type.FieldsOf<T>> & {
      readonly [STATEMENTS_FIELD]: Option.Option<OpenStatement.Statements>;
    } & VersionTree.TimestampsBeside<Type.FieldsOf<T>>
>;

type Translatable<T extends Type.Any> = Locale.TranslatableKeys<T["fields"]> & string;

/** A row of a translated type's locale view: the instance's, beside one locale's text. */
export type LocaleRow<T extends Type.Any> = Simplify<
  InstanceRow<T> & {
    readonly [K in Translatable<T> as `${K}InLocale`]: Option.Option<
      Type.FieldsOf<T>[K & keyof Type.FieldsOf<T>] extends infer A
        ? A extends Option.Option<infer B>
          ? B
          : NonNullable<A>
        : never
    >;
  } & {
    readonly [LOCALE_KEY]: Option.Option<string>;
    /** The translatable fields the locale carries, empty ones included. */
    readonly [CARRIED_FIELD]: Option.Option<ReadonlyArray<string>>;
    readonly localeBase: Option.Option<boolean>;
    readonly localeRevision: Option.Option<number>;
    readonly localeLineage: Option.Option<Locale.Lineage>;
  }
>;

type TranslatedName<Members extends Type.Any> = Members extends Type.Any
  ? [Translatable<Members>] extends [never]
    ? never
    : Members["name"]
  : never;

/** What `views` takes. */
export interface ViewsConfig<PV, V = {}> {
  /** The schema every view is created in; `public` when absent. */
  readonly schema?: PgSchema;
  /** Per pointer of `tables.root.pointers`, the types that get a view at the version it names. */
  readonly pointers?: PV;
  /**
   * Other names for some views, by the name each would have:
   * `{ blog_post_view: "current_post" }`.
   */
  readonly names?: V;
}

/** The views of an aggregate's types, by the type's name. */
export interface Views<Members extends Type.Any, PV = {}, V = {}> {
  /** Every type's instances, its subtypes' included, at their current version (`${leaf}_view`). */
  readonly leaves: {
    readonly [N in Members["name"]]: View<
      VersionTree.ViewName<V, `${LeafOf<N>}_view`>,
      InstanceRow<Named<Members, N>>
    >;
  };
  /** Every translated type's, one row per locale (`${leaf}_locale_view`). */
  readonly keyed: {
    readonly [N in TranslatedName<Members>]: View<
      VersionTree.ViewName<V, `${LeafOf<N>}_locale_view`>,
      LocaleRow<Named<Members, N>>
    >;
  };
  /** Per pointer, its types' views at the version it names, with when that took effect. */
  readonly pointers: {
    readonly [P in keyof PV & string]: {
      readonly leaves: {
        readonly [N in PointerNames<PV, P> & Members["name"]]: View<
          VersionTree.ViewName<V, `${LeafOf<N>}_${P}_view`>,
          Simplify<InstanceRow<Named<Members, N>> & PointerRow<P>>
        >;
      };
      readonly keyed: {
        readonly [N in PointerNames<PV, P> & TranslatedName<Members>]: View<
          VersionTree.ViewName<V, `${LeafOf<N>}_locale_${P}_view`>,
          Simplify<LocaleRow<Named<Members, N>> & PointerRow<P>>
        >;
      };
    };
  };
  /** Every type is a leaf, so there are no branch views. */
  readonly branches: {};
}

type PointerNames<PV, P extends keyof PV> =
  PV[P] extends ReadonlyArray<infer N extends string> ? N : never;
type PointerRow<P extends string> = { readonly [Q in `${P}At`]: DateTime.Utc };

/**
 * The current-version views of `ontology`'s types, as `VersionTree.views`
 * derives them, typed from each type's fields and keyed by its name:
 *
 *     const views = OntologyTree.views(works)
 *     db.select({ title: views.leaves.BlogPost.title }).from(views.leaves.BlogPost)
 *
 * Throws `VersionTreeError` as `VersionTree.views` does.
 */
export const views = <
  Members extends Type.Any,
  const PV extends Readonly<globalThis.Record<string, ReadonlyArray<Members["name"]>>> = {},
  const V extends Readonly<globalThis.Record<string, string>> = {},
>(
  ontology: Derived<Members>,
  config: ViewsConfig<PV, V> = {},
): Views<Members, PV, V> => {
  const { tree, tables, leaves } = ontology;
  const leafNamed = (name: string): string =>
    Option.getOrElse(Record.get(leaves, name), () =>
      fail(`"${name}" is not a type of the ontology`),
    );
  const pointers: Readonly<globalThis.Record<string, ReadonlyArray<string>>> =
    config.pointers ?? {};
  const byLeaf = Record.map(pointers, (names) => Array.map(names, leafNamed));
  const derived = VersionTree.views(tree, tables, {
    ...(config.schema !== undefined && { schema: config.schema }),
    ...(config.names !== undefined && { names: config.names }),
    // SAFETY: `leafNamed` gives leaves of the tree, whose names its run-time declaration can't type.
    pointers: cast<typeof byLeaf, Readonly<globalThis.Record<string, ReadonlyArray<never>>>>(
      byLeaf,
    ),
  });
  const byType = (found: Readonly<globalThis.Record<string, Table.AnyTable>>) =>
    Record.getSomes(Record.map(leaves, (leaf) => Record.get(found, leaf)));
  // SAFETY: each view was derived from its type's leaf, whose columns `InstanceRow` and
  // `LocaleRow` read.
  return cast<object, Views<Members, PV, V>>({
    leaves: byType(derived.leaves),
    keyed: byType(derived.keyed),
    pointers: Record.map(derived.pointers, (each) => ({
      leaves: byType(each.leaves),
      keyed: byType(each.keyed),
    })),
    branches: {},
  });
};
