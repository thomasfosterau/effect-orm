import * as Array from "effect/Array";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Role } from "@thomasfosterau/effect-orm-pg";
import { Branch, Connection, Connector, Credentials } from "../src/index.ts";
import * as Fake from "./fake.ts";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  email: Column.text(),
});
const reader = Role.make("app_reader");
const writer = Role.make("app_writer");
const app = Database.make("app", {
  users,
  readUsers: Role.grant(reader, ["SELECT"], [users]),
  writeUsers: Role.grant(writer, ["SELECT", "INSERT", "UPDATE", "DELETE"], [users]),
});

/**
 * Run `effect` against a fake PlanetScale whose branches are all one PGlite
 * database, and whose roles are created there as login roles.
 */
const run = <A, E, R>(
  effect: (fake: ReturnType<typeof Fake.make>) => Effect.Effect<A, E, R>,
  options: Fake.FakeOptions = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fake = Fake.make({
      ...options,
      onRole: (name) => sql.unsafe(`CREATE ROLE "${name}" LOGIN`).pipe(Effect.asVoid, Effect.orDie),
    });
    return yield* effect(fake).pipe(
      Effect.provide(fake.layer()),
      Effect.provideService(Connector.Connector, () => Effect.succeed(sql)),
    );
  }).pipe(Effect.provide(PgliteClient.layer({})));

const isMember = (role: string, group: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ ok: boolean }>(`SELECT pg_has_role('${role}', '${group}', 'MEMBER') AS ok`)
      .withoutTransform.pipe(Effect.map((rows) => Array.getUnsafe(rows, 0).ok)),
  );

describe("Credentials", () => {
  it("builds usernames and URLs for the primary, replicas and PgBouncer", () => {
    const creds: Credentials.Credentials = {
      host: "abc.horizon.psdb.cloud",
      username: "svc.b1",
      password: Redacted.make("x"),
      database: "postgres",
    };
    expect(Credentials.username(creds)).toBe("svc.b1");
    expect(Credentials.username(creds, "replica")).toBe("svc.b1|replica");
    expect(Credentials.username(creds, { replica: "r-7f3k" })).toBe("svc.b1|r-7f3k");
    expect(Credentials.port()).toBe(5432);
    expect(Credentials.port({ pooled: true })).toBe(6432);
    expect(() => Credentials.port({ pooled: true, target: "replica" })).toThrow(/PgBouncer/);
  });

  it("encodes the replica suffix and password in URLs", () => {
    const url = Credentials.url(
      {
        host: "abc.horizon.psdb.cloud",
        username: "svc.b1",
        password: Redacted.make("p@ss/word"),
        database: "postgres",
      },
      { target: "replica" },
    );
    expect(Redacted.value(url)).toBe(
      "postgresql://svc.b1%7Creplica:p%40ss%2Fword@abc.horizon.psdb.cloud:5432/postgres?sslmode=verify-full",
    );
  });

  it.live("creates credentials and grants them declared roles", () =>
    run(({ fake, log }) =>
      Effect.gen(function* () {
        yield* Branch.migrate({ database: "app" }, app);
        const creds = yield* Credentials.create(
          { database: "app" },
          { name: "api", roles: [reader] },
        );
        expect(creds).toMatchObject({ username: "api.mainid", role: "api", database: "postgres" });
        expect(yield* isMember("api", "app_reader")).toBe(true);
        expect(yield* isMember("api", "app_writer")).toBe(false);
        // The login role itself has none of PlanetScale's built-in roles.
        expect(
          Array.fromIterable(MutableHashMap.values(fake.roles)).find(
            (value) => value.name === "api",
          )?.inherited,
        ).toEqual([]);
        // Each admin connection is short-lived and inherits `postgres`, and is deleted after.
        const admins = fake.calls
          .filter((call) => call.method === "POST")
          .map((call) => call.body)
          .filter(Schema.is(Fake.RoleBody))
          .filter((other) => other.inherited_roles[0] === "postgres");
        expect(admins.map((admin) => admin.ttl)).toEqual([600, 600]);
        expect(log().filter((line) => line.startsWith("DELETE"))).toHaveLength(2);
      }),
    ),
  );

  it.live("deletes the credentials again when granting fails", () =>
    run(({ fake }) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Credentials.create({ database: "app" }, { name: "api", roles: ["not_declared"] }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(
          Array.fromIterable(MutableHashMap.values(fake.roles)).map((value) => value.name),
        ).toEqual([]);
      }),
    ),
  );
});

describe("Branch.preview", () => {
  it.live("creates, migrates and hands out credentials, then cleans everything up", () =>
    run(
      ({ fake, log }) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const preview = yield* Branch.preview({ database: "app", name: "pr-7" }, app, {
            roles: [writer],
            wait: { interval: "1 millis" },
          }).pipe(Scope.provide(scope));

          expect(preview.branch).toMatchObject({ name: "pr-7", ready: true });
          expect(
            preview.plan.statements.some((statement) =>
              statement.startsWith(`CREATE TABLE "users"`),
            ),
          ).toBe(true);
          expect(preview.credentials.username).toBe(`${preview.credentials.role}.pr-7id`);
          expect(yield* isMember(preview.credentials.role ?? "", "app_writer")).toBe(true);

          // One admin connection migrated and granted.
          const roleCalls = log().filter((line) => line.includes("/roles"));
          expect(roleCalls).toEqual([
            "POST /databases/app/branches/pr-7/roles",
            "POST /databases/app/branches/pr-7/roles",
            "DELETE /databases/app/branches/pr-7/roles/r1",
          ]);
          expect(MutableHashMap.has(fake.branches, "pr-7")).toBe(true);

          yield* Scope.close(scope, Exit.void);
          expect(MutableHashMap.size(fake.roles)).toBe(0);
          expect(MutableHashMap.has(fake.branches, "pr-7")).toBe(false);
          expect(log().slice(-2)).toEqual([
            "DELETE /databases/app/branches/pr-7/roles/r2",
            "DELETE /databases/app/branches/pr-7",
          ]);
        }),
      { pollsUntilReady: 1 },
    ),
  );
});

describe("Connection.config", () => {
  it.live("connects replicas directly and the primary through PgBouncer when pooled", () =>
    Effect.gen(function* () {
      const seen: globalThis.Array<unknown> = [];
      const client = yield* SqlClient.SqlClient;
      const creds = {
        host: "abc.horizon.psdb.cloud",
        username: "svc.b1",
        password: Redacted.make("pw"),
        database: "postgres",
      };
      const config = Connection.config(creds, {
        replicas: ["r-1", "r-2"],
        pooled: true,
        client: { applicationName: "api" },
      });
      expect(config.replicas).toHaveLength(2);
      yield* Effect.forEach(
        [config.primary, ...(config.replicas ?? [])],
        (layer) => Effect.scoped(Layer.build(layer)),
        { concurrency: 1, discard: true },
      ).pipe(
        Effect.provideService(Connector.Connector, (credentials, options) => {
          seen.push(Connector.pgConfig(credentials, options));
          return Effect.succeed(client);
        }),
      );
      expect(seen).toMatchObject([
        { port: 6432, username: "svc.b1", prepare: false, ssl: true, applicationName: "api" },
        { port: 5432, username: "svc.b1|r-1", ssl: true, applicationName: "api" },
        { port: 5432, username: "svc.b1|r-2", ssl: true, applicationName: "api" },
      ]);
      expect(seen[1]).not.toHaveProperty("prepare");
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});
