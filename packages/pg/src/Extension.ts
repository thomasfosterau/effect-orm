/**
 * Postgres extensions, declared instead of bootstrapped by hand:
 *
 *     const pgvector = Extension.make("vector")
 *     const trgm = Extension.make("pg_trgm", { version: "1.6" })
 *
 *     const docs = Table.make("docs", {
 *       id: Column.uuid(),
 *       embedding: pgvector.type("vector(1024)", Schema.Array(Schema.Number)),
 *     })
 *
 * The migrator creates an extension before anything that depends on it,
 * moves it with `ALTER EXTENSION ... UPDATE` or `SET SCHEMA`, and drops it
 * when it is no longer declared. A column made with `type` depends on its
 * extension, so the extension can't be forgotten.
 *
 * An extension provides its name as a requirement (see `Requirement`), and
 * a column made with `type` requires it: `Database.make` fails to type check
 * when a table uses a column of an extension the database doesn't declare.
 * For needs a column type doesn't show (a default or check that calls an
 * extension's function), use `Table.requires(table, extension)`.
 */
import type { AnyCodec, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { custom } from "@thomasfosterau/effect-orm/Column";
import type { Requirement } from "@thomasfosterau/effect-orm";
import { SchemaObject } from "@thomasfosterau/effect-orm";

export interface ExtensionOptions {
  /** The schema to install its objects in. Postgres picks one when omitted. */
  readonly schema?: string;
  /** The version to install, or update to. The default version when omitted. */
  readonly version?: string;
}

export interface ExtensionDefinition {
  readonly schema?: string;
  readonly version?: string;
}

export interface Extension<Name extends string = string>
  extends SchemaObject.SchemaObject, Requirement.Provides<Name> {
  readonly name: Name;
  /**
   * A column of a type the extension provides. It depends on the extension,
   * and requires it of the database its table is declared in.
   */
  readonly type: <S extends AnyCodec>(
    sqlType: string,
    schema: S,
    options?: { readonly readAs?: string },
  ) => ColumnBuilder<Requirement.With<S, Name>>;
}

export const make = <const Name extends string>(
  name: Name,
  options: ExtensionOptions = {},
): Extension<Name> => {
  const extension = SchemaObject.make(
    {
      kind: "extension",
      name,
      snapshot: () => ({
        dependsOn: [],
        definition: {
          ...(options.schema !== undefined ? { schema: options.schema } : {}),
          ...(options.version !== undefined ? { version: options.version } : {}),
        } satisfies ExtensionDefinition,
      }),
    },
    {
      name,
      type: <S extends AnyCodec>(
        sqlType: string,
        schema: S,
        typeOptions?: { readonly readAs?: string },
      ) =>
        custom(sqlType, schema, {
          dependsOn: [extension],
          ...(typeOptions?.readAs !== undefined ? { readAs: typeOptions.readAs } : {}),
        }) as ColumnBuilder<Requirement.With<S, Name>>,
    },
  ) as unknown as Extension<Name>;
  return extension;
};
