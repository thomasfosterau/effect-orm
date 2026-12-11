/**
 * Roles and grants on a real Postgres (`POSTGRES_URL`), where privileges are
 * enforced: PGlite runs everything as a superuser. Roles are cluster-wide,
 * so every name here is unique to the run.
 */
import { PgClient } from "@effect/sql-pg";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Role } from "@thomasfosterau/effect-orm-pg";

const url = process.env.POSTGRES_URL;
const id = `${process.pid}_${Date.now().toString(36)}`;
const schema = `roles_${id}`;

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`CREATE SCHEMA "${schema}"`);
      return yield* effect.pipe(
        Effect.ensuring(Effect.ignore(sql.unsafe(`DROP SCHEMA "${schema}" CASCADE`))),
      );
    }).pipe(
      Effect.provide(
        PgClient.layer({
          url: Redacted.make(url!),
          maxConnections: 1,
          startupParameters: { search_path: schema },
        }),
      ),
    ),
  );

describe.skipIf(url === undefined)("Postgres roles and grants (real Postgres)", () => {
  it("enforces the declared grants on a member login role", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const users = Table.make("users", {
          id: Column.integer().autoIncrement(),
          email: Column.text(),
        });
        const reader = Role.make(`reader_${id}`);
        const login = `login_${id}`;
        yield* Migrator.apply(
          Database.make("app", { users, readUsers: Role.grant(reader, ["SELECT"], [users]) }),
        );
        yield* sql.unsafe(`INSERT INTO users (email) VALUES ('ada@example.com')`);
        yield* sql.unsafe(`CREATE ROLE "${login}" LOGIN`);
        yield* sql.unsafe(`GRANT USAGE ON SCHEMA "${schema}" TO "${login}"`);
        yield* sql.unsafe(Role.grantTo([reader], login));

        const asLogin = <A>(text: string) =>
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe(`SET LOCAL ROLE "${login}"`);
              return yield* sql.unsafe<A & object>(text);
            }),
          );
        expect(yield* asLogin<{ email: string }>(`SELECT email FROM users`)).toEqual([
          { email: "ada@example.com" },
        ]);
        const denied = yield* Effect.flip(asLogin(`INSERT INTO users (email) VALUES ('x')`));
        expect((denied as { reason?: { _tag: string } }).reason?._tag).toBe("AuthorizationError");

        // Dropping the declaration revokes and drops the role; the login role stays.
        yield* Migrator.apply(Database.make("app", { users }));
        const left = yield* sql.unsafe<{ rolname: string }>(
          `SELECT rolname FROM pg_roles WHERE rolname IN ('reader_${id}', '${login}')`,
        );
        expect(left.map((r) => r.rolname)).toEqual([login]);
        yield* sql.unsafe(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${login}"`);
        yield* sql.unsafe(`DROP ROLE "${login}"`);
      }),
    ));
});
