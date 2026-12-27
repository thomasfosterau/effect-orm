/**
 * PlanetScale Postgres branches, migrated from the declaration. A branch is
 * an empty Postgres cluster of its own (no schema is copied from its
 * parent), so a migrated branch per pull request or test run is:
 *
 *     const { credentials } = yield* Branch.preview(
 *       { database: "app", name: `pr-${pr}` },
 *       app,
 *       { roles: [writer] },
 *     )
 *     // run the app or the tests against `credentials`; the branch is
 *     // deleted when the scope closes
 *
 * PlanetScale Postgres has no deploy requests (those are Vitess only):
 * schema changes are plain DDL, which `migrate` runs with effect-orm's
 * migrator, against any branch, production included.
 */
import * as Effect from "effect/Effect";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Database, Migration } from "@thomasfosterau/effect-orm";
import { Migrator } from "@thomasfosterau/effect-orm-pg";
import * as Api from "./Api.ts";
import * as Credentials from "./Credentials.ts";

export interface BranchOptions extends Api.CreateBranchOptions {
  /** Polling for the branch to be ready. */
  readonly wait?: Api.WaitOptions;
}

/** Create a branch and wait until it serves queries. */
export const create = (database: string, options: BranchOptions) =>
  Effect.gen(function* () {
    yield* Api.createBranch(database, options);
    return yield* Api.waitForBranch(database, options.name, options.wait);
  });

/** `create`, deleting the branch when the scope closes. */
export const scoped = (database: string, options: BranchOptions) =>
  Effect.acquireRelease(create(database, options), () =>
    Effect.ignore(Api.deleteBranch(database, options.name)),
  );

export interface MigrateOptions extends Migration.ApplyOptions {
  /**
   * The connection to migrate with. Defaults to short-lived credentials
   * inheriting PlanetScale's `postgres` role (`Credentials.admin`).
   */
  readonly admin?: Effect.Effect<
    SqlClient.SqlClient,
    Api.PlanetScaleError | SqlError,
    Scope.Scope | Api.Api
  >;
}

/** Migrate a branch to `declared` with effect-orm's Postgres migrator. */
export const migrate = <D extends Database.AnyDatabase>(
  ref: Credentials.BranchRef,
  declared: D,
  options: MigrateOptions = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* options.admin ?? Credentials.admin(ref);
      return yield* Effect.provideService(
        Migrator.apply(declared, options),
        SqlClient.SqlClient,
        sql,
      );
    }),
  );

export interface PreviewOptions extends Omit<BranchOptions, "name">, MigrateOptions {
  /** Declared roles for the credentials (see `Credentials.create`). */
  readonly roles?: Credentials.CreateOptions["roles"];
  /** PlanetScale built-in roles for the credentials. */
  readonly inherit?: Credentials.CreateOptions["inherit"];
}

/**
 * A fresh branch for a pull request or a test run: create it, migrate it to
 * `declared`, and make credentials with `roles`. One admin connection both
 * migrates and grants, so the role that created the declared roles is the
 * one granting them. The credentials and the branch are deleted when the
 * scope closes.
 */
export const preview = <D extends Database.AnyDatabase>(
  branch: { readonly database: string; readonly name: string },
  declared: D,
  options: PreviewOptions = {},
) =>
  Effect.gen(function* () {
    const { roles, inherit, allowDestructive, allowRevert, lock, admin, ...createOptions } =
      options;
    const info = yield* scoped(branch.database, { ...createOptions, name: branch.name });
    const ref = { database: branch.database, branch: branch.name };
    const { plan, credentials } = yield* Effect.acquireRelease(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = Effect.succeed(yield* admin ?? Credentials.admin(ref));
          const migration = yield* migrate(ref, declared, {
            ...definedKeys({ allowDestructive, allowRevert, lock }),
            admin: connection,
          });
          const creds = yield* Credentials.create(ref, {
            ...definedKeys({ roles, inherit }),
            admin: connection,
          });

          return { plan: migration, credentials: creds };
        }),
      ),
      ({ credentials: creds }) =>
        Effect.ignore(Credentials.remove(ref, creds, { successor: "postgres" })),
    );

    return { branch: info, plan, credentials };
  });
