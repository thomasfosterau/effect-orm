import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import {
  Column,
  Extensions,
  PgCron,
  PgDuckdb,
  PgHintPlan,
  PgPartman,
  PgSqueeze,
  Pgvector,
  Pgvectorscale,
  Postgis,
  Roaringbitmap,
  Timescaledb,
  Tin,
  Hypopg,
} from "@thomasfosterau/effect-orm-pg";
import * as ClusterExtensions from "../src/ClusterExtensions.ts";
import * as Fake from "./fake.ts";
import * as Record from "effect/Record";

const ref = { database: "app", branch: "main" };

/** A fake cluster: its extensions, and change requests that complete after `polls` polls. */
const cluster = (enabled: ReadonlyArray<string>, polls = 1) => {
  const { fake, layer, log } = Fake.make();
  const state = {
    enabled: [...enabled],
    changes: MutableHashMap.empty<
      string,
      { polls: number; extensions: globalThis.Array<string> }
    >(),
  };
  const enableable = [
    "pg_cron",
    "pg_duckdb",
    "pg_hint_plan",
    "pg_squeeze",
    "pg_stat_statements",
    "timescaledb",
    "pg_partman_bgw",
    "auto_explain",
  ];
  fake.override = (call) => {
    const base = "/v1/organizations/acme/databases/app/branches/main";
    if (call.method === "GET" && call.path === `${base}/extensions`) {
      return Option.some([
        200,
        [
          ...enableable.map((name) => ({
            name,
            can_enable: true,
            enabled: state.enabled.includes(name),
            parameters: [],
          })),
          { name: "vector", can_enable: false, enabled: null, parameters: [] },
        ],
      ] as const);
    }
    if (call.method === "PATCH" && call.path === `${base}/changes`) {
      const id = `c${MutableHashMap.size(state.changes) + 1}`;
      MutableHashMap.set(state.changes, id, {
        polls: 0,
        extensions: [...Schema.decodeUnknownSync(ExtensionsBody)(call.body).extensions],
      });
      return Option.some([200, { id, state: "queued" }] as const);
    }
    const match = call.path.match(/\/changes\/([^/]+)$/);
    if (call.method === "GET" && match) {
      const found = MutableHashMap.get(state.changes, Array.getUnsafe(match, 1));
      if (Option.isNone(found))
        return Option.some([404, { code: "not_found", message: "No such change" }] as const);
      const change = found.value;
      change.polls++;
      if (change.polls > polls) state.enabled = change.extensions;
      return Option.some([
        200,
        { id: match[1], state: change.polls > polls ? "completed" : "resizing" },
      ] as const);
    }
    return Option.none();
  };
  return { fake, layer, log, state };
};

/** The body of a cluster-extensions change request. */
const ExtensionsBody = Schema.Struct({ extensions: Schema.Array(Schema.String) });

describe("ClusterExtensions", () => {
  it("has a typed extension value for every extension PlanetScale offers", () => {
    const typed: ReadonlyArray<string> = [
      ...Record.values(Extensions).map((value) => value.name),
      ...[
        Postgis,
        Pgvector,
        Pgvectorscale,
        Hypopg,
        PgCron,
        PgDuckdb,
        PgHintPlan,
        PgPartman,
        PgSqueeze,
        Roaringbitmap,
        Timescaledb,
        Tin,
      ].map((match) => match.extension.name),
    ];
    const missing = Record.toEntries(ClusterExtensions.catalog)
      .filter(([name, entry]) => !("clusterOnly" in entry) && !Array.contains(typed, name))
      .map(([name]) => name);
    expect(missing).toEqual([]);
  });

  it("finds the declared extensions that need the cluster", () => {
    const events = Table.make("events", { id: Column.integer().primaryKey() });
    const app = Database.make(
      "app",
      PgCron.extension,
      Timescaledb.extension,
      Pgvector.extension,
      events,
    );
    expect(ClusterExtensions.needingCluster(ClusterExtensions.declared(app))).toEqual([
      "pg_cron",
      "timescaledb",
    ]);
  });

  it.live("enables what is missing, keeps what is enabled, and waits for the change", () =>
    Effect.gen(function* () {
      const { layer, log, state, fake } = cluster(["pg_stat_statements"]);
      const app = Database.make("app", PgCron.extension, PgSqueeze.extension, Pgvector.extension);
      const change = yield* ClusterExtensions.ensure(ref, app, {
        parameters: { pgconf: { "cron.database_name": "postgres" } },
        wait: { interval: "1 millis" },
      }).pipe(Effect.provide(layer()));
      expect(change).toMatchObject({ id: "c1", state: "completed" });
      expect(log()).toEqual([
        "GET /databases/app/branches/main/extensions",
        "PATCH /databases/app/branches/main/changes",
        "GET /databases/app/branches/main/changes/c1",
        "GET /databases/app/branches/main/changes/c1",
      ]);
      expect(Array.getUnsafe(fake.calls, 1).body).toEqual({
        extensions: ["pg_cron", "pg_squeeze", "pg_stat_statements"],
        parameters: { pgconf: { "cron.database_name": "postgres" } },
      });
      expect(state.enabled).toEqual(["pg_cron", "pg_squeeze", "pg_stat_statements"]);
    }),
  );

  it.live("makes no change when everything is enabled", () =>
    Effect.gen(function* () {
      const { layer, log } = cluster(["pg_cron"]);
      const change = yield* ClusterExtensions.ensure(
        ref,
        Database.make("app", PgCron.extension),
      ).pipe(Effect.provide(layer()));
      expect(change).toBeUndefined();
      expect(log()).toEqual(["GET /databases/app/branches/main/extensions"]);
      // Nothing to enable: not even a request.
      const { layer: layer2, log: log2 } = cluster([]);
      yield* ClusterExtensions.ensure(ref, Database.make("app", Pgvector.extension)).pipe(
        Effect.provide(layer2()),
      );
      expect(log2()).toEqual([]);
    }),
  );

  it.live("refuses an extension the cluster can't enable", () =>
    Effect.gen(function* () {
      const { layer } = cluster([]);
      const error = yield* Effect.flip(ClusterExtensions.enable(ref, ["pg_cron", "nope"])).pipe(
        Effect.provide(layer()),
      );
      expect(error).toMatchObject({ _tag: "ExtensionNotOfferedError", names: ["nope"] });
    }),
  );
});
