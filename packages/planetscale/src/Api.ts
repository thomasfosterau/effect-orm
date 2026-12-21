/**
 * The slice of PlanetScale's REST API this package uses: Postgres branches
 * and roles. Authenticate with a service token:
 *
 *     const ApiLive = Api.layerConfig.pipe(Layer.provide(FetchHttpClient.layer))
 *     // PLANETSCALE_ORGANIZATION, PLANETSCALE_SERVICE_TOKEN
 *     // (and PLANETSCALE_SERVICE_TOKEN_ID for tokens made before bearer tokens)
 *
 * Every call fails with `PlanetScaleError`, carrying the HTTP status and
 * PlanetScale's error code, so `catchTag` can tell a missing branch (404)
 * from a conflict (409) or a rate limit (429).
 */
import { parseJson } from "@thomasfosterau/effect-orm/internal/json";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Arr from "effect/Array";
import * as R from "effect/Record";
import * as P from "effect/Predicate";
import * as Option from "effect/Option";

/** A PlanetScale API call failed. */
export class PlanetScaleError extends Data.TaggedError("PlanetScaleError")<{
  /** `POST /organizations/acme/databases/app/branches`. */
  readonly request: string;
  /** The HTTP status, or `undefined` when no response came back. */
  readonly status: number | undefined;
  /** PlanetScale's error code, e.g. `not_found`. */
  readonly code: string | undefined;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ApiOptions {
  /** The organization's slug, e.g. `acme`. */
  readonly organization: string;
  /** A service token. Sent as `Bearer <token>`, or `<id>:<token>` when `tokenId` is set. */
  readonly token: Redacted.Redacted<string>;
  /** The id of a service token made before bearer tokens. */
  readonly tokenId?: string;
  /** Defaults to `https://api.planetscale.com/v1`. */
  readonly baseUrl?: string;
}

export interface ApiClient {
  readonly organization: string;
  /** Send a request to a path under `/organizations/<organization>`. */
  readonly request: (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    options?: {
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | undefined>>;
    },
  ) => Effect.Effect<unknown, PlanetScaleError>;
}

/** A PlanetScale API client, for one organization. */
export class Api extends Context.Service<Api, ApiClient>()("effect-orm-planetscale/Api") {}

const ErrorBody = Schema.Struct({
  code: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});

export const make = (options: ApiOptions): Effect.Effect<ApiClient, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const base = `${options.baseUrl ?? "https://api.planetscale.com/v1"}/organizations/${encodeURIComponent(options.organization)}`;
    const authorization = () =>
      options.tokenId === undefined
        ? `Bearer ${Redacted.value(options.token)}`
        : `${options.tokenId}:${Redacted.value(options.token)}`;
    const request: ApiClient["request"] = (method, path, opts = {}) => {
      const label = `${method} /organizations/${options.organization}${path}`;
      const fail = (
        status: number | undefined,
        code: string | undefined,
        message: string,
        cause?: unknown,
      ) => new PlanetScaleError({ request: label, status, code, message, cause });
      let req = HttpClientRequest.make(method)(`${base}${path}`).pipe(
        HttpClientRequest.setHeader("authorization", authorization()),
        HttpClientRequest.acceptJson,
      );
      const query = R.toEntries(opts.query ?? {}).filter(
        (e): e is [string, string] => e[1] !== undefined,
      );
      if (Arr.isReadonlyArrayNonEmpty(query)) req = HttpClientRequest.setUrlParams(req, query);
      if (opts.body !== undefined) req = HttpClientRequest.bodyJsonUnsafe(req, opts.body);
      return http.execute(req).pipe(
        Effect.mapError((cause) =>
          fail(undefined, undefined, `Request failed: ${cause.message}`, cause),
        ),
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            const text = yield* Effect.mapError(response.text, (cause) =>
              fail(response.status, undefined, "Could not read the response", cause),
            );
            const json: unknown =
              text === ""
                ? undefined
                : yield* Effect.try({
                    try: () => parseJson(text),
                    catch: (cause) =>
                      fail(response.status, undefined, `Not JSON: ${text.slice(0, 200)}`, cause),
                  });
            if (response.status >= 200 && response.status < 300) return json;
            const body = Schema.decodeUnknownOption(ErrorBody)(json);
            const code = Option.isSome(body) ? body.value.code : undefined;
            const message =
              Option.isSome(body) && body.value.message !== undefined
                ? body.value.message
                : `HTTP ${response.status}`;
            return yield* fail(response.status, code, message);
          }),
        ),
      );
    };
    return { organization: options.organization, request };
  });

/** An `Api` from options. */
export const layer = (options: ApiOptions): Layer.Layer<Api, never, HttpClient.HttpClient> =>
  Layer.effect(Api, make(options));

/**
 * An `Api` from `PLANETSCALE_ORGANIZATION`, `PLANETSCALE_SERVICE_TOKEN` and,
 * for older tokens, `PLANETSCALE_SERVICE_TOKEN_ID`.
 */
export const layerConfig: Layer.Layer<Api, Config.ConfigError, HttpClient.HttpClient> =
  Layer.effect(
    Api,
    Effect.gen(function* () {
      const organization = yield* Config.String("PLANETSCALE_ORGANIZATION");
      const token = yield* Config.Redacted("PLANETSCALE_SERVICE_TOKEN");
      const tokenId = yield* Config.option(Config.String("PLANETSCALE_SERVICE_TOKEN_ID"));
      return yield* make(
        definedKeys({
          organization,
          token,
          tokenId: Option.isSome(tokenId) ? tokenId.value : undefined,
        }),
      );
    }),
  );

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

const decode =
  <S extends Schema.Constraint & { readonly DecodingServices: never }>(
    schema: S,
    request: string,
  ) =>
  (json: unknown) =>
    Effect.mapError(
      Schema.decodeUnknownEffect(schema)(json),
      (cause) =>
        new PlanetScaleError({
          request,
          status: undefined,
          code: undefined,
          message: `Unexpected response: ${String(cause)}`,
          cause,
        }),
    );

export const BranchInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** Whether the branch serves queries yet. */
  ready: Schema.Boolean,
  production: Schema.optional(Schema.Boolean),
  state: Schema.OptionFromOptionalNullOr(Schema.String),
});
export type BranchInfo = typeof BranchInfo.Type;

export const RoleInfo = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The host to connect to. */
  access_host_url: Schema.String,
  /** The user to connect as: `<name>.<branch id>`. */
  username: Schema.String,
  /** The role's name in Postgres, without the branch suffix. */
  base_username: Schema.String,
  /** Only returned when the role is created or reset. */
  password: Schema.OptionFromOptionalNullOr(Schema.String),
  database_name: Schema.String,
  expires_at: Schema.OptionFromOptionalNullOr(Schema.String),
  inherited_roles: Schema.optional(Schema.Array(Schema.String)),
});
export type RoleInfo = typeof RoleInfo.Type;

const path = (...segments: ReadonlyArray<string>) =>
  segments.map((s) => `/${encodeURIComponent(s)}`).join("");

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

export interface CreateBranchOptions {
  readonly name: string;
  /** Defaults to the database's default branch. Postgres branches do not copy its schema. */
  readonly parentBranch?: string;
  /** Region slug. Defaults to the database's region. */
  readonly region?: string;
  /** e.g. `PS_DEV`. Required with `backupId`. */
  readonly clusterSize?: string;
  /** Restore this backup's schema and data into the branch. */
  readonly backupId?: string;
  /** Restore the last successful backup (Data Branching). */
  readonly seedData?: "last_successful_backup";
  /** Postgres major version, e.g. `"17"`. */
  readonly majorVersion?: string;
}

/** Create a branch. It is not ready at once: see `waitForBranch`. */
export const createBranch = (database: string, options: CreateBranchOptions) =>
  Effect.gen(function* () {
    const api = yield* Api;
    const p = path("databases", database, "branches");
    const json = yield* api.request("POST", p, {
      body: {
        name: options.name,
        ...(options.parentBranch !== undefined ? { parent_branch: options.parentBranch } : {}),
        ...(options.region !== undefined ? { region: options.region } : {}),
        ...(options.clusterSize !== undefined ? { cluster_size: options.clusterSize } : {}),
        ...(options.backupId !== undefined ? { backup_id: options.backupId } : {}),
        ...(options.seedData !== undefined ? { seed_data: options.seedData } : {}),
        ...(options.majorVersion !== undefined ? { major_version: options.majorVersion } : {}),
      },
    });
    return yield* decode(BranchInfo, `POST ${p}`)(json);
  });

export const getBranch = (database: string, branch: string) =>
  Effect.gen(function* () {
    const api = yield* Api;
    const p = path("databases", database, "branches", branch);
    return yield* decode(BranchInfo, `GET ${p}`)(yield* api.request("GET", p));
  });

export const deleteBranch = (database: string, branch: string) =>
  Effect.gen(function* () {
    const api = yield* Api;
    yield* api.request("DELETE", path("databases", database, "branches", branch));
  });

export interface WaitOptions {
  /** How often to poll. Defaults to every 2 seconds. */
  readonly interval?: Duration.Input;
  /** How long to wait in all. Defaults to 10 minutes. */
  readonly timeout?: Duration.Input;
}

/** The branch is still not ready after `WaitOptions.timeout`. */
export class BranchNotReadyError extends Data.TaggedError("BranchNotReadyError")<{
  readonly database: string;
  readonly branch: string;
}> {}

/** Poll a branch until it is ready to serve queries. */
export const waitForBranch = (database: string, branch: string, options: WaitOptions = {}) =>
  getBranch(database, branch).pipe(
    Effect.filterOrFail(
      (info) => info.ready,
      () => new BranchNotReadyError({ database, branch }),
    ),
    Effect.retry({
      while: (e) => P.isTagged(e, "BranchNotReadyError"),
      schedule: Schedule.spaced(options.interval ?? Duration.seconds(2)),
    }),
    Effect.timeoutOrElse({
      duration: options.timeout ?? Duration.minutes(10),
      orElse: () => Effect.fail(new BranchNotReadyError({ database, branch })),
    }),
  );

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

export interface CreateRoleOptions {
  /** Defaults to a name PlanetScale picks. */
  readonly name?: string;
  /** Seconds until the credentials expire. Never, when omitted. */
  readonly ttl?: number;
  /**
   * PlanetScale's built-in roles to inherit, e.g. `pg_read_all_data` or
   * `postgres`. Defaults to none: grant declared roles instead.
   */
  readonly inheritedRoles?: ReadonlyArray<string>;
}

/** Create login credentials on a branch. The password is only returned here. */
export const createRole = (database: string, branch: string, options: CreateRoleOptions = {}) =>
  Effect.gen(function* () {
    const api = yield* Api;
    const p = path("databases", database, "branches", branch, "roles");
    const json = yield* api.request("POST", p, {
      body: {
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
        inherited_roles: options.inheritedRoles ?? [],
      },
    });
    return yield* decode(RoleInfo, `POST ${p}`)(json);
  });

/**
 * Delete credentials. Objects the role owns go to `successor` (a role id or
 * username), which PlanetScale requires when there are any.
 */
export const deleteRole = (
  database: string,
  branch: string,
  id: string,
  options: { readonly successor?: string } = {},
) =>
  Effect.gen(function* () {
    const api = yield* Api;
    yield* api.request("DELETE", path("databases", database, "branches", branch, "roles", id), {
      query: { successor: options.successor },
    });
  });
