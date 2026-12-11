/**
 * Migration files for Alchemy's database resources, which apply a folder of
 * migrations and track them in `__alchemy_migrations`. This is
 * `MigrationFiles` from the core package, with the dialect named by a string
 * so that the `EffectOrm.Schema` resource can store it as JSON.
 */
import * as Files from "@thomasfosterau/effect-orm/MigrationFiles";
import { dialect as postgres } from "@thomasfosterau/effect-orm-pg/Migrator";
import { dialect as sqlite } from "@thomasfosterau/effect-orm-sqlite/Migrator";

export * from "@thomasfosterau/effect-orm/MigrationFiles";

export type Dialect = "postgres" | "sqlite";

export const dialects: Record<Dialect, Files.Dialect> = { postgres, sqlite };

export interface GenerateOptions extends Omit<Files.GenerateOptions, "dialect"> {
  readonly dialect: Dialect;
}

const resolve = (options: GenerateOptions): Files.GenerateOptions => ({
  ...options,
  dialect: dialects[options.dialect],
});

/** What the next migration would hold, without writing anything. */
export const pending = (options: GenerateOptions) => Files.pending(resolve(options));

/** Write the next migration for the declaration, if it differs from the newest stored snapshot. */
export const generate = (options: GenerateOptions) => Files.generate(resolve(options));

/** Check a migrations folder against the declaration, without a database (see `MigrationFiles.check`). */
export const check = (options: GenerateOptions) => Files.check(resolve(options));

export interface BaselineOptions extends Omit<Files.BaselineOptions, "dialect"> {}

/** Take a Postgres folder over from drizzle-kit (see `MigrationFiles.baseline`). */
export const baseline = (options: BaselineOptions) =>
  Files.baseline({ ...options, dialect: postgres });
