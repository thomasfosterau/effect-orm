/**
 * Postgres extensions, declared instead of bootstrapped by hand:
 *
 *     const pgvector = Pgvector.extension // typed values for well-known extensions
 *     const trgm = Extensions.pgTrgm.with({ version: "1.6" })
 *     const mine = Extension.make("my_extension", { requires: [Extensions.citext] })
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
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import { custom } from "./internal/custom.ts";
import type * as Dialect from "@thomasfosterau/effect-orm/Dialect";
import { Requirement } from "@thomasfosterau/effect-orm";
import { SchemaObject } from "@thomasfosterau/effect-orm";

export interface ExtensionOptions<Requires extends Extension<string, any> = never> {
  /** The schema to install its objects in. Postgres picks one when omitted. */
  readonly schema?: string;
  /** The version to install, or update to. The default version when omitted. */
  readonly version?: string;
  /**
   * Extensions this one needs (`postgis_topology` needs `postgis`). They are
   * created first, and a database that declares this one must declare them.
   */
  readonly requires?: ReadonlyArray<Requires>;
}

export interface ExtensionDefinition {
  readonly schema?: string;
  readonly version?: string;
}

export interface Extension<Name extends string = string, Deps extends string = never>
  extends SchemaObject.SchemaObject, Requirement.Provides<Name>, Requirement.Requires<Deps> {
  readonly name: Name;
  /** The extensions it needs (see `ExtensionOptions.requires`). */
  readonly requires: ReadonlyArray<Extension<string, any>>;
  /**
   * A column of a type the extension provides. It depends on the extension,
   * and requires it of the database its table is declared in.
   */
  readonly type: <S extends AnyCodec>(
    sqlType: string,
    schema: S,
    options?: { readonly readAs?: string },
  ) => ColumnBuilder<Dialect.With<Requirement.With<S, Name>, "postgres">>;
  /**
   * The same extension, installed in another schema or at another version:
   * `Postgis.extension.with({ schema: "extensions" })`.
   */
  readonly with: (options: Omit<ExtensionOptions, "requires">) => Extension<Name, Deps>;
}

/**
 * An extension, by its SQL name. For the well-known ones, import a typed
 * value from `Extensions` instead.
 */
export const make = <const Name extends string, Requires extends Extension<string, any> = never>(
  name: Name,
  options: ExtensionOptions<Requires> = {},
): Extension<Name, Requires["name"]> => {
  const requires = options.requires ?? [];
  const extension: Extension<Name, Requires["name"]> = Requirement.providing<Name>()(
    Requirement.needing<Requires["name"]>()(
      SchemaObject.make(
        {
          kind: "extension",
          name,
          snapshot: (ctx) => ({
            dependsOn: requires.map(ctx.keyOf),
            definition: {
              ...definedKeys({ schema: options.schema, version: options.version }),
            } satisfies ExtensionDefinition,
          }),
        },
        {
          name,
          requires,
          type: <S extends AnyCodec>(
            sqlType: string,
            schema: S,
            typeOptions?: { readonly readAs?: string },
          ) =>
            // SAFETY: the column is the extension's type, which requires the extension, as the
            // declared builder states.
            custom(sqlType, schema, {
              dependsOn: [extension],
              ...definedKeys({
                readAs: typeOptions?.readAs,
              }),
            }) as ColumnBuilder<Dialect.With<Requirement.With<S, Name>, "postgres">>,
          with: (next: Omit<ExtensionOptions, "requires">) =>
            make(name, { ...options, ...next, requires }),
        },
      ),
    ),
  );
  return extension;
};
