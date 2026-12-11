/**
 * Custom Postgres types: enums and domains.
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

export interface EnumType<Values extends ReadonlyArray<string>> extends SchemaObject.SchemaObject {
  readonly name: string;
  /** The Postgres schema the type lives in, if not the default one. */
  readonly namespace?: string | undefined;
  readonly values: Values;
}

export interface EnumDefinition {
  readonly values: ReadonlyArray<string>;
}

const enumType = <const Values extends ReadonlyArray<string>>(
  name: string,
  values: Values,
  options?: { readonly namespace?: string | undefined },
): EnumType<Values> =>
  SchemaObject.make(
    {
      kind: "enum",
      name,
      namespace: options?.namespace,
      snapshot: () => ({ dependsOn: [], definition: { values } satisfies EnumDefinition }),
    },
    { name, values, namespace: options?.namespace },
  );

export { enumType as enum };

export interface DomainOptions {
  /** A CHECK constraint over `VALUE`. */
  readonly check?: string;
  readonly notNull?: boolean;
  /** A SQL default expression. */
  readonly defaultSql?: string;
  /** The Postgres schema the domain lives in, if not the default one. */
  readonly namespace?: string | undefined;
}

export interface DomainType<S extends Schema.Codec<any, any, never, never>>
  extends SchemaObject.SchemaObject {
  readonly name: string;
  readonly baseType: string;
  readonly schema: S;
  readonly namespace?: string | undefined;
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
    {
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
    },
    { name, baseType, schema, namespace: options.namespace },
  );
