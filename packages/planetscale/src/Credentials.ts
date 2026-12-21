/**
 * PlanetScale Postgres credentials, and credentials that carry the roles you
 * declared with the schema (`Role` from `@thomasfosterau/effect-orm-pg`):
 *
 *     const reader = Role.make("app_reader")
 *     const app = Database.make("app", {
 *       users,
 *       readUsers: Role.grant(reader, ["SELECT"], [users]),
 *     })
 *
 *     // Login credentials that can do what `app_reader` can, and no more
 *     const creds = yield* Credentials.create({ database: "app", branch: "main" }, {
 *       roles: [reader],
 *       ttl: Duration.days(7),
 *     })
 *
 * PlanetScale creates the login role (with none of its built-in privileges
 * unless you ask for some), then an admin connection grants it the declared
 * roles. The roles must exist: migrate the branch first (`Branch.migrate`).
 */
import * as Option from "effect/Option";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Role } from "@thomasfosterau/effect-orm-pg";
import * as Api from "./Api.ts";
import * as Connector from "./Connector.ts";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Arr from "effect/Array";

/** Where a PlanetScale Postgres database branch is. */
export interface BranchRef {
  /** The PlanetScale database's name. */
  readonly database: string;
  /** Defaults to `main`. */
  readonly branch?: string;
}

/** How to log in to a branch. */
export interface Credentials {
  /** e.g. `xxxxxxxx.horizon.psdb.cloud`. */
  readonly host: string;
  /** `<role>.<branch id>`: the branch id routes the connection. */
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  /** The Postgres database inside the branch, usually `postgres`. */
  readonly database: string;
  /** PlanetScale's id for the role, to delete or renew it. */
  readonly id?: string;
  /** The role's name in Postgres, without the branch suffix. */
  readonly role?: string;
  readonly expiresAt?: Date;
}

/** Where a connection goes: the primary, any replica, or one replica by its stable token. */
export type Target = "primary" | "replica" | { readonly replica: string };

/** Direct connections to Postgres. Replicas are only reachable here. */
export const directPort = 5432;
/** PlanetScale's PgBouncer. Always the primary. */
export const pooledPort = 6432;

/**
 * The username for a target: `|replica` (any replica) or `|r-<token>`
 * (one replica) after the routing suffix.
 */
export const username = (credentials: Credentials, target: Target = "primary"): string =>
  target === "primary"
    ? credentials.username
    : `${credentials.username}|${target === "replica" ? "replica" : target.replica}`;

export interface UrlOptions {
  readonly target?: Target;
  /** Through PgBouncer (port 6432). Only for the primary. */
  readonly pooled?: boolean;
}

/** Thrown when asking for a pooled replica connection, which PlanetScale does not route. */
export class PooledReplicaError extends Error {
  constructor() {
    super(
      "PlanetScale's PgBouncer (port 6432) only reaches the primary; connect replicas directly",
    );
  }
}

/** The port for a target. */
export const port = (options: UrlOptions = {}): number => {
  const target = options.target ?? "primary";
  if (options.pooled && target !== "primary") throw new PooledReplicaError();
  return options.pooled ? pooledPort : directPort;
};

/** A `postgresql://` URL, verifying TLS (`sslmode=verify-full`). */
export const url = (
  credentials: Credentials,
  options: UrlOptions = {},
): Redacted.Redacted<string> =>
  Redacted.make(
    `postgresql://${encodeURIComponent(username(credentials, options.target))}:${encodeURIComponent(
      Redacted.value(credentials.password),
    )}@${credentials.host}:${port(options)}/${encodeURIComponent(credentials.database)}?sslmode=verify-full`,
  );

/** Credentials from a role the API returned with its password. */
export const fromRole = (role: Api.RoleInfo): Credentials => {
  if (Option.isNone(role.password)) {
    throw new DeclarationError({
      message: `PlanetScale returned role ${role.name} without a password`,
    });
  }
  return definedKeys({
    host: role.access_host_url,
    username: role.username,
    password: Redacted.make(role.password.value),
    database: role.database_name,
    id: role.id,
    role: role.base_username,
    expiresAt: Option.getOrUndefined(
      Option.map(role.expires_at, (at) => DateTime.toDateUtc(DateTime.makeUnsafe(at))),
    ),
  });
};

export interface CreateOptions {
  /** A name for the role. PlanetScale picks one when omitted. */
  readonly name?: string;
  /** Declared roles to grant the credentials. */
  readonly roles?: ReadonlyArray<Role.Role | string>;
  /** PlanetScale's built-in roles to inherit (`pg_read_all_data`, `postgres`...). None by default. */
  readonly inherit?: ReadonlyArray<string>;
  /** When the credentials expire. Never, when omitted. */
  readonly ttl?: Duration.Input;
  /**
   * Who grants `roles`. Defaults to short-lived credentials inheriting
   * PlanetScale's `postgres` role (see `admin`). Pass the connection you
   * migrated with if your roles were created by another role.
   */
  readonly admin?: Effect.Effect<
    SqlClient.SqlClient,
    Api.PlanetScaleError | SqlError,
    Scope.Scope | Api.Api
  >;
}

const ttlSeconds = (ttl: Duration.Input | undefined) =>
  ttl === undefined
    ? undefined
    : Math.ceil(Duration.toMillis(Duration.fromInputUnsafe(ttl)) / 1000);

/**
 * Create login credentials on a branch and grant them declared roles. If
 * granting fails, the credentials are deleted again.
 */
export const create = (
  ref: BranchRef,
  options: CreateOptions = {},
): Effect.Effect<Credentials, Api.PlanetScaleError | SqlError, Api.Api> =>
  Effect.gen(function* () {
    const branch = ref.branch ?? "main";
    const ttl = ttlSeconds(options.ttl);
    const role = yield* Api.createRole(ref.database, branch, {
      ...definedKeys({ name: options.name, ttl }),
      inheritedRoles: options.inherit ?? [],
    });
    const credentials = fromRole(role);
    const roles = options.roles ?? [];
    if (Arr.isReadonlyArrayNonEmpty(roles)) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* options.admin ?? admin(ref);
          yield* sql.unsafe(Role.grantTo(roles, role.base_username));
        }),
      ).pipe(Effect.onError(() => Effect.ignore(Api.deleteRole(ref.database, branch, role.id))));
    }
    return credentials;
  });

/** Delete credentials made with `create`. */
export const remove = (
  ref: BranchRef,
  credentials: Credentials,
  options: { readonly successor?: string } = {},
) =>
  credentials.id === undefined
    ? Effect.die(new DeclarationError({ message: "These credentials have no PlanetScale role id" }))
    : Api.deleteRole(ref.database, ref.branch ?? "main", credentials.id, options);

/** `create`, deleting the credentials when the scope closes. */
export const scoped = (ref: BranchRef, options: CreateOptions = {}) =>
  Effect.acquireRelease(create(ref, options), (credentials) =>
    Effect.ignore(remove(ref, credentials, { successor: "postgres" })),
  );

/** How long the default admin credentials live, in seconds. */
export const adminTtl = 600;

/**
 * A connection with short-lived credentials inheriting PlanetScale's
 * `postgres` role, deleted when the scope closes (objects it created go to
 * `postgres`). Used to migrate and to grant roles.
 */
export const admin = (
  ref: BranchRef,
): Effect.Effect<SqlClient.SqlClient, Api.PlanetScaleError | SqlError, Scope.Scope | Api.Api> =>
  Effect.gen(function* () {
    const credentials = yield* scopedInherit(ref, ["postgres"], adminTtl);
    const connect = yield* Connector.Connector;
    return yield* connect(credentials, { target: "primary" });
  });

const scopedInherit = (ref: BranchRef, inherit: ReadonlyArray<string>, ttl: number) =>
  Effect.acquireRelease(
    Effect.map(
      Api.createRole(ref.database, ref.branch ?? "main", { ttl, inheritedRoles: inherit }),
      fromRole,
    ),
    (credentials) => Effect.ignore(remove(ref, credentials, { successor: "postgres" })),
  );
