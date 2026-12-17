/**
 * Custom Postgres types: enums, domains and ranges.
 *
 *     const mood = Type.enum("mood", ["happy", "sad"])
 *     const email = Type.domain("email", "text", Schema.String, { check: "VALUE ~ '^[^@]+@[^@]+$'" })
 *
 *     const people = Table.make("people", {
 *       mood: Column.enumOf(mood),       // decodes to "happy" | "sad"
 *       email: Column.domainOf(email),   // decodes with the domain's schema
 *     })
 *
 * Types used by a column are created before its table, even when they are
 * not declared in the database themselves. The migrator changes them in
 * place where Postgres can: new enum values become `ALTER TYPE ... ADD
 * VALUE`, domain constraints and defaults are altered. Anything else (a
 * removed enum value, a new base type) is an `UnsupportedChangeError`: it
 * needs a hand-written migration.
 */
import type * as Schema from "effect/Schema";
import { SchemaObject } from "@thomasfosterau/effect-orm";
import * as Range from "./Range.ts";
import { defined, definedKeys } from "@thomasfosterau/effect-orm/internal/defined";

export interface EnumType<Values extends ReadonlyArray<string>> extends SchemaObject.SchemaObject {
  readonly name: string;
  /** The Postgres schema the type lives in, if not the default one. */
  readonly namespace?: string;
  readonly values: Values;
}

export interface EnumDefinition {
  readonly values: ReadonlyArray<string>;
}

const enumType = <const Values extends ReadonlyArray<string>>(
  name: string,
  values: Values,
  options?: { readonly namespace?: string },
): EnumType<Values> =>
  SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "enum",
      name,
      namespace: options?.namespace,
      snapshot: () => ({ dependsOn: [], definition: { values } satisfies EnumDefinition }),
    }),
    { name, values, ...definedKeys({ namespace: options?.namespace }) },
  );

export { enumType as enum };

export interface DomainOptions {
  /** A CHECK constraint over `VALUE`. */
  readonly check?: string;
  readonly notNull?: boolean;
  /** A SQL default expression. */
  readonly defaultSql?: string;
  /** The Postgres schema the domain lives in, if not the default one. */
  readonly namespace?: string;
}

export interface DomainType<S extends Schema.Codec<any, any, never, never>>
  extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly baseType: string;
  readonly schema: S;
  readonly namespace?: string;
}

export interface DomainDefinition {
  readonly baseType: string;
  readonly check?: string;
  readonly notNull: boolean;
  readonly defaultSql?: string;
}

export const domain = <S extends Schema.Codec<any, any, never, never>>(
  name: string,
  baseType: string,
  schema: S,
  options: DomainOptions = {},
): DomainType<S> =>
  SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "domain",
      name,
      namespace: options.namespace,
      snapshot: () => ({
        dependsOn: [],
        definition: {
          baseType,
          notNull: options.notNull ?? false,
          ...(options.check !== undefined ? { check: options.check } : {}),
          ...(options.defaultSql !== undefined ? { defaultSql: options.defaultSql } : {}),
        } satisfies DomainDefinition,
      }),
    }),
    { name, baseType, schema, ...definedKeys({ namespace: options.namespace }) },
  );

// ---------------------------------------------------------------------------
// Range types
// ---------------------------------------------------------------------------

export interface RangeOptions {
  /** A function giving the difference of two elements as `double precision` (helps GiST indexes). */
  readonly subtypeDiff?: string;
  /** A function that canonicalizes a range (discrete subtypes, like `int4range`'s). */
  readonly canonical?: string;
  /** The subtype's operator class, for ordering. */
  readonly subtypeOpclass?: string;
  /** The subtype's collation (text subtypes). */
  readonly collation?: string;
  /** The multirange type's name, when not the one Postgres derives. */
  readonly multirangeTypeName?: string;
  /** The Postgres schema the type lives in, if not the default one. */
  readonly namespace?: string;
}

export interface RangeDefinition {
  readonly subtype: string;
  readonly subtypeDiff?: string;
  readonly canonical?: string;
  readonly subtypeOpclass?: string;
  readonly collation?: string;
  readonly multirangeTypeName?: string;
}

/** A custom range type over `S` (`Type.range`): columns with `Column.rangeOf`. */
export interface RangeType<S extends Range.Subtype> extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly namespace?: string;
  readonly subtype: S;
  /** The multirange type Postgres creates with it. */
  readonly multirangeName: string;
}

/**
 * `CREATE TYPE name AS RANGE (SUBTYPE = subtype, ...)`, with its multirange
 * type. Values are `Range`s of the subtype's element type, like the
 * built-in ranges, and the `Postgres.range*` operators take them.
 *
 *     const floatrange = Type.range("floatrange", "double precision", { subtypeDiff: "float8mi" })
 *     Table.make("readings", { band: Column.rangeOf(floatrange) })
 */
export const range = <const S extends Range.Subtype>(
  name: string,
  subtype: S,
  options: RangeOptions = {},
): RangeType<S> => {
  const definition: RangeDefinition = {
    subtype,
    ...(options.subtypeDiff !== undefined ? { subtypeDiff: options.subtypeDiff } : {}),
    ...(options.canonical !== undefined ? { canonical: options.canonical } : {}),
    ...(options.subtypeOpclass !== undefined ? { subtypeOpclass: options.subtypeOpclass } : {}),
    ...(options.collation !== undefined ? { collation: options.collation } : {}),
    ...(options.multirangeTypeName !== undefined
      ? { multirangeTypeName: options.multirangeTypeName }
      : {}),
  };
  return SchemaObject.make(
    defined<SchemaObject.Definition>({
      kind: "range",
      name,
      namespace: options.namespace,
      snapshot: () => ({ dependsOn: [], definition }),
    }),
    {
      name,
      ...definedKeys({ namespace: options.namespace }),
      subtype,
      multirangeName: options.multirangeTypeName ?? Range.multirangeName(name),
    },
  );
};
