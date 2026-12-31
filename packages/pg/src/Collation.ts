/**
 * Postgres collations: `CREATE COLLATION`, declared with the schema.
 *
 *     const caseless = Collation.make("caseless", {
 *       provider: "icu",
 *       locale: "und-u-ks-level2",
 *       deterministic: false,
 *     })
 *
 *     const users = Table.make("users", { email: Column.text().collate(caseless) })
 *     db.select().from(users).orderBy(asc(collate(users.email, "C")))
 *
 * A column or expression that uses a declared collation names it by the
 * object, so the migrator creates it first. Built-in collations (`"C"`,
 * `"POSIX"`, `"und-x-icu"`...) are named by string. A collation is not
 * changed in place: changing one needs a hand-written migration, since the
 * columns and indexes that use it would have to be rebuilt.
 */
import { Dialect, Migration, SchemaObject } from "@thomasfosterau/effect-orm";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import type { MutableFields } from "@thomasfosterau/effect-orm/internal/row";
import type { CollationRef } from "@thomasfosterau/effect-orm/Column";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Predicate from "effect/Predicate";
import { definedEntries } from "@thomasfosterau/effect-orm/internal/defined";

export interface Options {
  /** `icu` or `libc` (Postgres's default); `builtin` on Postgres 17+. */
  readonly provider?: "icu" | "libc" | "builtin";
  /** The locale, for both `LC_COLLATE` and `LC_CTYPE`. */
  readonly locale?: string;
  readonly lcCollate?: string;
  readonly lcCtype?: string;
  /**
   * `false` for a nondeterministic collation (ICU only), where strings that
   * compare equal need not be identical: case- or accent-insensitive ones.
   */
  readonly deterministic?: boolean;
  /** ICU tailoring rules (Postgres 16+). */
  readonly rules?: string;
  /** The Postgres schema the collation lives in, if not the default one. */
  readonly namespace?: string;
}

export interface Collation extends SchemaObject.SchemaObject, CollationRef {
  readonly name: string;
  readonly namespace?: string;
}

export interface CollationDefinition {
  readonly provider?: string;
  readonly locale?: string;
  readonly lcCollate?: string;
  readonly lcCtype?: string;
  readonly deterministic?: boolean;
  readonly rules?: string;
  /** `CREATE COLLATION ... FROM existing`. */
  readonly from?: string;
}

const declare = (name: string, definition: CollationDefinition, namespace?: string) =>
  // SAFETY: the schema object is the collation, as `Collation` states.
  SchemaObject.make(
    definedKeys({
      kind: "collation",
      name,
      namespace,
      snapshot: () => ({ dependsOn: [], definition }),
    }),
    {
      name,
      namespace,
      collation: Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(namespace), name),
    },
  ) as Collation;

export const make = (name: string, options: Options): Collation => {
  const { namespace, ...rest } = options;
  const definition: MutableFields = {};
  Array.forEach(definedEntries(rest), ([key, value]) => {
    definition[key] = value;
  });
  return declare(name, definition, namespace);
};

/** `CREATE COLLATION name FROM existing`: a copy of another collation under a new name. */
export const copy = (
  name: string,
  from: string | CollationRef,
  options?: { readonly namespace?: string },
): Collation =>
  declare(
    name,
    { from: Predicate.isString(from) ? Dialect.postgres.quote(from) : from.collation },
    options?.namespace,
  );

const lit = Dialect.postgres.literal;

/** The migrator's renderer for `collation` objects. */
export const kinds = {
  collation: Migration.kind<CollationDefinition>({
    create: (value) => {
      const definition = value.definition;
      const name = Dialect.quoteQualified(
        Dialect.postgres,
        Option.fromUndefinedOr(value.namespace),
        value.name,
      );
      if (definition.from !== undefined)
        return [`CREATE COLLATION ${name} FROM ${definition.from}`];
      const options = [
        definition.provider !== undefined ? `provider = ${definition.provider}` : undefined,
        definition.locale !== undefined ? `locale = ${lit(definition.locale)}` : undefined,
        definition.lcCollate !== undefined
          ? `lc_collate = ${lit(definition.lcCollate)}`
          : undefined,
        definition.lcCtype !== undefined ? `lc_ctype = ${lit(definition.lcCtype)}` : undefined,
        definition.deterministic !== undefined
          ? `deterministic = ${definition.deterministic}`
          : undefined,
        definition.rules !== undefined ? `rules = ${lit(definition.rules)}` : undefined,
      ].filter((text) => text !== undefined);
      return [`CREATE COLLATION ${name} (${options.join(", ")})`];
    },
    drop: (options) => [
      `DROP COLLATION IF EXISTS ${Dialect.quoteQualified(Dialect.postgres, Option.fromUndefinedOr(options.namespace), options.name)}`,
    ],
    replace: (_before, after) =>
      Migration.unsupported(
        `Collation ${after.name}: changing a collation needs a hand-written migration (the columns and indexes that use it must be rebuilt)`,
      ),
  }),
} satisfies Record<string, Migration.KindRenderer>;
