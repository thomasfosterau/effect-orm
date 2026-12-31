import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema, Role } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer({})));

const query = <A extends object>(text: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<A>(text).withoutTransform.pipe(Effect.map((rows) => [...rows])),
  );

/** `role`'s privileges on `table`, in the order of `privileges`. */
const privileges = (role: string, table: string) =>
  query<{ p: string }>(
    `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p
     WHERE has_table_privilege('${role}', '${table}', p)`,
  ).pipe(Effect.map((rows) => rows.map((row) => row.p)));

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  email: Column.text(),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  title: Column.text(),
});

const reader = Role.make("app_reader");
const writer = Role.make("app_writer");

describe("Postgres roles and grants", () => {
  it.effect("creates roles before their grants, and grants on tables", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(
          Database.make("app", {
            users,
            posts,
            reader,
            readAll: Role.grant(reader, ["SELECT"], [users, posts]),
            // `writer` is only referenced, not declared: it is created anyway.
            writePosts: Role.grant(writer, ["DELETE", "SELECT", "INSERT"], [posts]),
          }),
        );
        const create = plan.statements.findIndex((statement) =>
          statement.includes(`CREATE ROLE "app_reader"`),
        );
        const grant = plan.statements.findIndex((statement) =>
          statement.startsWith(`GRANT SELECT ON "users"`),
        );
        expect(create).toBeGreaterThanOrEqual(0);
        expect(grant).toBeGreaterThan(create);
        expect(plan.statements).toContain(
          `GRANT SELECT, INSERT, DELETE ON "posts" TO "app_writer"`,
        );
        expect(yield* privileges("app_reader", "users")).toEqual(["SELECT"]);
        expect(yield* privileges("app_reader", "posts")).toEqual(["SELECT"]);
        expect(yield* privileges("app_writer", "posts")).toEqual(["SELECT", "INSERT", "DELETE"]);
        expect(yield* privileges("app_writer", "users")).toEqual([]);
        const login = yield* query<{ rolcanlogin: boolean }>(
          `SELECT rolcanlogin FROM pg_roles WHERE rolname = 'app_writer'`,
        );
        expect(login).toEqual([{ rolcanlogin: false }]);
      }),
    ),
  );

  it.effect("changes privileges in place, keeping the role's members", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(
          Database.make("app", {
            users,
            readUsers: Role.grant(reader, ["SELECT"], [users]),
          }),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE ROLE service LOGIN`);
        yield* sql.unsafe(Role.grantTo([reader], "service"));

        const plan = yield* Migrator.apply(
          Database.make("app", {
            users,
            readUsers: Role.grant(reader, ["SELECT", "UPDATE"], [users]),
          }),
        );
        expect(plan.statements).toEqual([
          `REVOKE SELECT ON "users" FROM "app_reader"`,
          `GRANT SELECT, UPDATE ON "users" TO "app_reader"`,
        ]);
        expect(yield* privileges("service", "users")).toEqual(["SELECT", "UPDATE"]);
      }),
    ),
  );

  it.effect("revokes grants before dropping their role", () =>
    run(
      Effect.gen(function* () {
        const v1 = Table.make("users", { id: Column.integer(), email: Column.text() });
        yield* Migrator.apply(
          Database.make("app", { v1, readUsers: Role.grant(reader, ["SELECT"], [v1]) }),
        );
        const plan = yield* Migrator.apply(Database.make("app", { v1 }));
        expect(plan.statements).toEqual([
          `REVOKE SELECT ON "users" FROM "app_reader"`,
          `DROP ROLE IF EXISTS "app_reader"`,
        ]);
        expect(yield* query(`SELECT 1 FROM pg_roles WHERE rolname = 'app_reader'`)).toEqual([]);
      }),
    ),
  );

  it.effect("grants on a whole schema, including tables created later", () =>
    run(
      Effect.gen(function* () {
        const core = PgSchema.make("core");
        const nodes = core.table("nodes", { id: Column.integer() });
        yield* Migrator.apply(
          Database.make("app", { core, nodes, readCore: Role.grant(reader, ["SELECT"], core) }),
        );
        expect(yield* privileges("app_reader", "core.nodes")).toEqual(["SELECT"]);

        const edges = core.table("edges", { id: Column.integer() });
        yield* Migrator.apply(
          Database.make("app", {
            core,
            nodes,
            edges,
            readCore: Role.grant(reader, ["SELECT"], core),
          }),
        );
        expect(yield* privileges("app_reader", "core.edges")).toEqual(["SELECT"]);

        const usage = yield* query<{ ok: boolean }>(
          `SELECT has_schema_privilege('app_reader', 'core', 'USAGE') AS ok`,
        );
        expect(usage).toEqual([{ ok: true }]);
      }),
    ),
  );

  it.effect("grants USAGE on the schema of tables it grants on", () =>
    run(
      Effect.gen(function* () {
        const core = PgSchema.make("core");
        const nodes = core.table("nodes", { id: Column.integer() });
        const plan = yield* Migrator.apply(
          Database.make("app", { nodes, readNodes: Role.grant(reader, ["SELECT"], [nodes]) }),
        );
        expect(plan.statements).toContain(`GRANT USAGE ON SCHEMA "core" TO "app_reader"`);
        expect(plan.statements).toContain(`GRANT SELECT ON "core"."nodes" TO "app_reader"`);
      }),
    ),
  );

  it.effect("adopts a role that already exists", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE ROLE app_reader NOLOGIN`);
        yield* Migrator.apply(
          Database.make("app", { users, readUsers: Role.grant(reader, ["SELECT"], [users]) }),
        );
        expect(yield* privileges("app_reader", "users")).toEqual(["SELECT"]);
      }),
    ),
  );

  it("rejects an empty grant", () => {
    expect(() => Role.grant(reader, [], [users])).toThrow(/no privileges/);
    expect(() => Role.grant(reader, ["SELECT"], [])).toThrow(/no tables/);
  });
});
