import * as Arr from "effect/Array";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Role } from "@thomasfosterau/effect-orm-pg";
import { Branch, Connector, Credentials } from "../src/index.ts";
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
const run = <A, E>(
  effect: (fake: ReturnType<typeof Fake.make>) => Effect.Effect<A, E, any>,
  options: Fake.FakeOptions = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fake = Fake.make({
        ...options,
        onRole: (name) =>
          Effect.runPromise(Effect.asVoid(sql.unsafe(`CREATE ROLE "${name}" LOGIN`))),
      });
      return yield* effect(fake).pipe(
        Effect.provide(fake.layer()),
        Effect.provideService(Connector.Connector, () => Effect.succeed(sql)),
      ) as Effect.Effect<A, E>;
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

const isMember = (role: string, group: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .unsafe<{ ok: boolean }>(`SELECT pg_has_role('${role}', '${group}', 'MEMBER') AS ok`)
      .withoutTransform.pipe(Effect.map((rows) => Arr.getUnsafe(rows, 0).ok)),
  );

describe("Credentials", () => {
  it("builds usernames and URLs for the primary, replicas and PgBouncer", () => {
    const creds: Credentials.Credentials = {
      host: "abc.horizon.psdb.cloud",
      username: "svc.b1",
      password: { _tag: "x" } as never,
      database: "postgres",
    };
    expect(Credentials.username(creds)).toBe("svc.b1");
    expect(Credentials.username(creds, "replica")).toBe("svc.b1|replica");
    expect(Credentials.username(creds, { replica: "r-7f3k" })).toBe("svc.b1|r-7f3k");
    expect(Credentials.port()).toBe(5432);
    expect(Credentials.port({ pooled: true })).toBe(6432);
    expect(() => Credentials.port({ pooled: true, target: "replica" })).toThrow(/PgBouncer/);
  });

  it("encodes the replica suffix and password in URLs", async () => {
    const { Redacted } = await import("effect");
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

  it("creates credentials and grants them declared roles", () =>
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
        expect([...fake.roles.values()].find((r) => r.name === "api")!.inherited).toEqual([]);
        // Each admin connection is short-lived and inherits `postgres`, and is deleted after.
        const admins = fake.calls.filter(
          (c) => c.method === "POST" && (c.body as any).inherited_roles?.[0] === "postgres",
        );
        expect(admins.map((c) => (c.body as any).ttl)).toEqual([600, 600]);
        expect(log().filter((l) => l.startsWith("DELETE"))).toHaveLength(2);
      }),
    ));

  it("deletes the credentials again when granting fails", () =>
    run(({ fake }) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Credentials.create({ database: "app" }, { name: "api", roles: ["not_declared"] }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect([...fake.roles.values()].map((r) => r.name)).toEqual([]);
      }),
    ));
});

describe("Branch.preview", () => {
  it("creates, migrates and hands out credentials, then cleans everything up", () =>
    run(
      ({ fake, log }) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const preview = yield* Branch.preview({ database: "app", name: "pr-7" }, app, {
            roles: [writer],
            wait: { interval: "1 millis" },
          }).pipe(Scope.provide(scope));

          expect(preview.branch).toMatchObject({ name: "pr-7", ready: true });
          expect(preview.plan.statements.some((s) => s.startsWith(`CREATE TABLE "users"`))).toBe(
            true,
          );
          expect(preview.credentials.username).toBe(`${preview.credentials.role}.pr-7id`);
          expect(yield* isMember(preview.credentials.role!, "app_writer")).toBe(true);

          // One admin connection migrated and granted.
          const roleCalls = log().filter((l) => l.includes("/roles"));
          expect(roleCalls).toEqual([
            "POST /databases/app/branches/pr-7/roles",
            "POST /databases/app/branches/pr-7/roles",
            "DELETE /databases/app/branches/pr-7/roles/r1",
          ]);
          expect(fake.branches.has("pr-7")).toBe(true);

          yield* Scope.close(scope, Exit.void);
          expect(fake.roles.size).toBe(0);
          expect(fake.branches.has("pr-7")).toBe(false);
          expect(log().slice(-2)).toEqual([
            "DELETE /databases/app/branches/pr-7/roles/r2",
            "DELETE /databases/app/branches/pr-7",
          ]);
        }),
      { pollsUntilReady: 1 },
    ));
});

describe("Connection.config", () => {
  it("connects replicas directly and the primary through PgBouncer when pooled", async () => {
    const { Connection } = await import("../src/index.ts");
    const { Redacted } = await import("effect");
    const seen: Array<unknown> = [];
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
    await Effect.runPromise(
      Effect.gen(function* () {
        for (const layer of [config.primary, ...config.replicas!]) {
          yield* Effect.scoped(Layer.build(layer));
        }
      }).pipe(
        Effect.provideService(Connector.Connector, (credentials, options) => {
          seen.push(Connector.pgConfig(credentials, options));
          return Effect.succeed({} as SqlClient.SqlClient);
        }),
      ),
    );
    expect(seen).toMatchObject([
      { port: 6432, username: "svc.b1", prepare: false, ssl: true, applicationName: "api" },
      { port: 5432, username: "svc.b1|r-1", ssl: true, applicationName: "api" },
      { port: 5432, username: "svc.b1|r-2", ssl: true, applicationName: "api" },
    ]);
    expect(seen[1]).not.toHaveProperty("prepare");
  });
});
