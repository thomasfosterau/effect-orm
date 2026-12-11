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
 * extension, so the extension can't be forgotten. Declare an extension on
 * the database, or let a column bring it in.
 */
import type { AnyCodec, ColumnBuilder } from "@thomasfosterau/effect-orm/Column";
import { custom } from "@thomasfosterau/effect-orm/Column";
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

export interface Extension extends SchemaObject.SchemaObject {
  readonly name: string;
  /** A column of a type the extension provides, depending on the extension. */
  readonly type: <S extends AnyCodec>(sqlType: string, schema: S) => ColumnBuilder<S>;
}

export const make = (name: string, options: ExtensionOptions = {}): Extension => {
  const extension: Extension = SchemaObject.make(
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
      type: <S extends AnyCodec>(sqlType: string, schema: S) =>
        custom(sqlType, schema, { dependsOn: [extension] }),
    },
  );
  return extension;
};
