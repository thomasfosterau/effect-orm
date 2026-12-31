/**
 * Extensions PlanetScale loads at server start (pg_cron, TimescaleDB,
 * pg_squeeze...) must be enabled on the cluster before `CREATE EXTENSION`
 * works. Doing that in the dashboard is a manual step before the first
 * migration; `ensure` does it from the declaration instead:
 *
 *     const app = Database.make("app", PgCron.extension, Timescaledb.extension, ...)
 *
 *     yield* ClusterExtensions.ensure({ database: "app", branch: "main" }, app)
 *     yield* Branch.migrate({ database: "app", branch: "main" }, app)
 *
 * `ensure` enables the declared extensions that need it and are not enabled
 * yet (one change request, which restarts the cluster: rolling, on a
 * production branch), waits for the change to complete, and does nothing
 * when they all are. `catalog` lists what PlanetScale offers.
 */
import { flow } from "effect/Function";
import * as Option from "effect/Option";
import * as HashMap from "effect/HashMap";
import { definedKeys } from "@thomasfosterau/effect-orm/internal/defined";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { type Database, Dialect, Snapshot } from "@thomasfosterau/effect-orm";
import * as Api from "./Api.ts";
import type { BranchRef } from "./Credentials.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface CatalogEntry {
  /** `native` ships with Postgres; `community` is third-party. */
  readonly source: "native" | "community";
  /** Must be enabled on the cluster (a restart) before `CREATE EXTENSION`. */
  readonly clusterEnable: boolean;
  /** Not created with `CREATE EXTENSION`: only enabled and configured on the cluster. */
  readonly clusterOnly?: boolean;
  /** Its functionality needs superuser rights (granted through PlanetScale's `postgres` role). */
  readonly superuser?: boolean;
  /** The version PlanetScale offers, on Postgres 18 (17 where it differs). */
  readonly version: string | { readonly 18: string; readonly 17: string };
  /** The effect-orm-pg module with its typed functions, or `Extensions` for an extension value only. */
  readonly module: string;
}

const native = (
  version: string | { 18: string; 17: string },
  options: {
    superuser?: boolean;
    clusterEnable?: boolean;
    clusterOnly?: boolean;
    module?: string;
  } = {},
): CatalogEntry => ({
  source: "native",
  clusterEnable: options.clusterEnable ?? false,
  ...definedKeys({
    clusterOnly: options.clusterOnly ? (true as const) : undefined,
    superuser: options.superuser ? (true as const) : undefined,
  }),
  version,
  module: options.module ?? "Extensions",
});

const community = (
  version: string | { 18: string; 17: string },
  module: string,
  options: { superuser?: boolean; clusterEnable?: boolean; clusterOnly?: boolean } = {},
): CatalogEntry => ({
  source: "community",
  clusterEnable: options.clusterEnable ?? false,
  ...definedKeys({
    clusterOnly: options.clusterOnly ? (true as const) : undefined,
    superuser: options.superuser ? (true as const) : undefined,
  }),
  version,
  module,
});

/**
 * The extensions PlanetScale Postgres offers (December 2026, Postgres 18.7
 * and 17.12), by the name `CREATE EXTENSION` takes. Each has a typed value
 * in effect-orm-pg: `Extensions.<name>`, or `<module>.extension`.
 */
export const catalog = {
  autoinc: native("1.0", { superuser: true }),
  auto_explain: native("1.0", { clusterEnable: true, clusterOnly: true, module: "—" }),
  bloom: native("1.0", { superuser: true }),
  btree_gin: native("1.3"),
  btree_gist: native({ 18: "1.8", 17: "1.7" }),
  citext: native({ 18: "1.8", 17: "1.6" }),
  cube: native("1.5"),
  dict_int: native("1.0"),
  dict_xsyn: native("1.0", { superuser: true }),
  earthdistance: native("1.2", { superuser: true }),
  fuzzystrmatch: native("1.2"),
  hstore: native("1.8"),
  insert_username: native("1.0", { superuser: true }),
  intagg: native("1.1", { superuser: true }),
  intarray: native("1.5"),
  isn: native({ 18: "1.3", 17: "1.2" }),
  lo: native({ 18: "1.2", 17: "1.1" }),
  ltree: native("1.3"),
  moddatetime: native("1.0", { superuser: true }),
  pg_stat_statements: native({ 18: "1.12", 17: "1.11" }, { superuser: true, clusterEnable: true }),
  pg_trgm: native("1.6"),
  pgcrypto: native({ 18: "1.4", 17: "1.3" }),
  pg_prewarm: native("1.2", { superuser: true }),
  pgrowlocks: native("1.2", { superuser: true }),
  pgstattuple: native("1.5", { superuser: true }),
  plpgsql: native("1.0"),
  postgres_fdw: native({ 18: "1.2", 17: "1.1" }, { superuser: true }),
  seg: native("1.4"),
  tablefunc: native("1.0"),
  tcn: native("1.0"),
  tsm_system_rows: native("1.0"),
  tsm_system_time: native("1.0"),
  unaccent: native("1.1"),
  "uuid-ossp": native("1.1"),

  address_standardizer: community("3.6.4", "Extensions", { superuser: true }),
  address_standardizer_data_us: community("3.6.4", "Extensions", { superuser: true }),
  hypopg: community("1.4.3", "Hypopg"),
  pg_cron: community("1.6.7", "PgCron", { superuser: true, clusterEnable: true }),
  pg_duckdb: community({ 18: "1.1.1", 17: "1.0.0" }, "PgDuckdb", {
    superuser: true,
    clusterEnable: true,
  }),
  pg_hint_plan: community({ 18: "1.8.0", 17: "1.7.1" }, "PgHintPlan", {
    superuser: true,
    clusterEnable: true,
  }),
  pg_partman: community("5.5.0", "PgPartman"),
  pg_partman_bgw: community("5.5.0", "PgPartman", { clusterEnable: true, clusterOnly: true }),
  pg_squeeze: community("1.9.1", "PgSqueeze", { superuser: true, clusterEnable: true }),
  vector: community("0.8.5", "Pgvector", { superuser: true }),
  vectorscale: community("0.9.0", "Pgvectorscale", { superuser: true }),
  postgis: community("3.6.4", "Postgis", { superuser: true }),
  postgis_sfcgal: community("3.6.4", "Extensions", { superuser: true }),
  postgis_tiger_geocoder: community("3.6.4", "Extensions"),
  postgis_topology: community("3.6.4", "Extensions", { superuser: true }),
  roaringbitmap: community("1.2.0", "Roaringbitmap", { superuser: true }),
  timescaledb: community("2.29.2", "Timescaledb", { clusterEnable: true }),
  tin: community("1.0.4", "Tin", { superuser: true }),
  wal2json: community("2.6", "Wal2json", { superuser: true, clusterOnly: true }),
} as const satisfies Record<string, CatalogEntry>;

export type Name = keyof typeof catalog;

/** Whether PlanetScale offers an extension of this name. */
export const isOffered = (name: string): name is Name => Object.hasOwn(catalog, name);

/** Of `names`, those PlanetScale must enable on the cluster first. */
export const needingCluster = (names: Iterable<string>): ReadonlyArray<string> =>
  Array.sort(
    Array.dedupe(names).filter((name) => isOffered(name) && catalog[name].clusterEnable),
    Order.String,
  );

/** The extensions a declaration creates, by name. */
export const declared = (database: Database.AnyDatabase): ReadonlyArray<string> =>
  Snapshot.fromDatabase(database, Dialect.postgres)
    .objects.filter((objectSnapshot) => objectSnapshot.kind === "extension")
    .map((objectSnapshot) => objectSnapshot.name);

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export const Parameter = Schema.Struct({
  name: Schema.String,
  namespace: Schema.optional(Schema.String),
  value: Schema.OptionFromOptionalNullOr(Schema.String),
  default_value: Schema.OptionFromOptionalNullOr(Schema.String),
  restart: Schema.optional(Schema.Boolean),
});
/** The type `Parameter` decodes to. */
export type Parameter = typeof Parameter.Type;

export const ClusterExtension = Schema.Struct({
  name: Schema.String,
  /** Whether it can be enabled or disabled on the cluster. */
  can_enable: Schema.Boolean,
  description: Schema.optional(Schema.String),
  /** Whether it is enabled on the cluster (`Option.none()` when that doesn't apply). */
  enabled: Schema.OptionFromNullOr(Schema.Boolean),
  internal: Schema.optional(Schema.Boolean),
  parameters: Schema.optional(Schema.Array(Parameter)),
});
export type ClusterExtension = typeof ClusterExtension.Type;

export const ChangeRequest = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  started_at: Schema.OptionFromOptionalNullOr(Schema.String),
  completed_at: Schema.OptionFromOptionalNullOr(Schema.String),
});
export type ChangeRequest = typeof ChangeRequest.Type;

const branchPath = (ref: BranchRef, ...rest: ReadonlyArray<string>) =>
  ["databases", ref.database, "branches", ref.branch ?? "main", ...rest]
    .map((text) => `/${encodeURIComponent(text)}`)
    .join("");

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  request: string,
) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError(
      (cause) =>
        new Api.PlanetScaleError({
          request,
          status: Option.none(),
          code: Option.none(),
          message: `Unexpected response: ${String(cause)}`,
          cause,
        }),
    ),
  );

/** The extensions a branch's cluster can enable, and whether each is. */
export const list = (ref: BranchRef) =>
  Effect.gen(function* () {
    const api = yield* Api.Api;
    const branchPathText = branchPath(ref, "extensions");
    return yield* decode(
      Schema.Array(ClusterExtension),
      `GET ${branchPathText}`,
    )(yield* api.request("GET", branchPathText));
  });

/** The branch's change request. */
export const getChange = (ref: BranchRef, id: string) =>
  Effect.gen(function* () {
    const api = yield* Api.Api;
    const branchPathText = branchPath(ref, "changes", id);
    return yield* decode(
      ChangeRequest,
      `GET ${branchPathText}`,
    )(yield* api.request("GET", branchPathText));
  });

/** A cluster change was canceled, or did not complete in time. */
export class ClusterChangeError extends Data.TaggedError("ClusterChangeError")<{
  readonly database: string;
  readonly branch: string;
  readonly id: string;
  readonly state: string;
}> {}

export interface WaitOptions {
  /** How often to poll. Defaults to every 5 seconds. */
  readonly interval?: Duration.Input;
  /** How long to wait in all. Defaults to 30 minutes. */
  readonly timeout?: Duration.Input;
}

/** Poll a change request until it completes; fail if it is canceled. */
export const waitForChange = (ref: BranchRef, id: string, options: WaitOptions = {}) => {
  const failed = (state: string) =>
    new ClusterChangeError({ database: ref.database, branch: ref.branch ?? "main", id, state });
  return getChange(ref, id).pipe(
    Effect.filterOrFail(
      (change) => change.state === "completed",
      (change) => failed(change.state),
    ),
    Effect.retry({
      while: (error) =>
        Predicate.isTagged(error, "ClusterChangeError") && error.state !== "canceled",
      schedule: Schedule.spaced(options.interval ?? Duration.seconds(5)),
    }),
    Effect.timeoutOrElse({
      duration: options.timeout ?? Duration.minutes(30),
      orElse: () => Effect.fail(failed("timed out")),
    }),
  );
};

export interface EnableOptions {
  /**
   * Cluster parameters to set in the same change, by namespace:
   * `{ pgconf: { "cron.database_name": "app" } }`.
   */
  readonly parameters?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Wait for the change to complete (the default), polling like this. */
  readonly wait?: WaitOptions | false;
}

/** An extension PlanetScale doesn't offer, or the cluster can't enable. */
export class ExtensionNotOfferedError extends Data.TaggedError("ExtensionNotOfferedError")<{
  readonly names: ReadonlyArray<string>;
}> {}

/**
 * Enable extensions on the cluster, keeping those already enabled. With
 * nothing to change, makes no request and returns `undefined`.
 */
export const enable = (ref: BranchRef, names: ReadonlyArray<string>, options: EnableOptions = {}) =>
  Effect.gen(function* () {
    if (Array.isReadonlyArrayEmpty(names) && options.parameters === undefined) return undefined;
    const available = yield* list(ref);
    const byName = HashMap.fromIterable(available.map((entry) => [entry.name, entry] as const));
    const unknown = names.filter(
      (name) => !Option.exists(HashMap.get(byName, name), (entry) => entry.can_enable),
    );
    if (Array.isReadonlyArrayNonEmpty(unknown))
      return yield* new ExtensionNotOfferedError({ names: unknown });
    const enabled = available
      .filter((entry) => Option.getOrElse(entry.enabled, () => false))
      .map((entry) => entry.name);
    const missing = names.filter((name) => !enabled.includes(name));
    if (Array.isReadonlyArrayEmpty(missing) && options.parameters === undefined) return undefined;
    const api = yield* Api.Api;
    const branchPathText = branchPath(ref, "changes");
    const change = yield* decode(
      ChangeRequest,
      `PATCH ${branchPathText}`,
    )(
      yield* api.request("PATCH", branchPathText, {
        body: {
          // The list replaces the cluster's: keep what is enabled.
          extensions: Array.sort(Array.dedupe([...enabled, ...names]), Order.String),
          ...definedKeys({ parameters: options.parameters }),
        },
      }),
    );

    return options.wait === false
      ? change
      : yield* waitForChange(ref, change.id, options.wait ?? {});
  });

/**
 * Enable on the cluster the extensions `database` declares that need it
 * (`catalog[name].clusterEnable`), before migrating. Returns the change
 * request, or `undefined` when they were all enabled.
 */
export const ensure = (
  ref: BranchRef,
  database: Database.AnyDatabase,
  options: EnableOptions = {},
) => enable(ref, needingCluster(declared(database)), options);
