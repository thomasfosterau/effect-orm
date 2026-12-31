import * as Effect from "effect/Effect";
import * as Array from "effect/Array";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, Dialect, eq, sql as expression } from "@thomasfosterau/effect-orm";
import { Migrator } from "../src/index.ts";
import { SqliteClient } from "../src/Client.ts";
import { analytics, app, events, users } from "./schema.ts";

const memory = () => SqliteClient.make({ filename: ":memory:" });

const run = <A, E>(
  effect: Effect.Effect<A, E, Reactivity.Reactivity | import("effect/Scope").Scope>,
) => Effect.scoped(effect).pipe(Effect.provide(Reactivity.layer));

const migrate = (database: typeof app | typeof analytics, sql: SqlClient.SqlClient) =>
  Migrator.apply(database).pipe(Effect.provideService(SqlClient.SqlClient, sql));

describe("Client", () => {
  it.live("routes each query to the database that declares its table", () =>
    run(
      Effect.gen(function* () {
        const appSql = yield* memory();
        const analyticsSql = yield* memory();
        yield* migrate(app, appSql);
        yield* migrate(analytics, analyticsSql);

        const db = yield* Client.make(
          Client.connect(app, { primary: Effect.succeed(appSql) }),
          Client.connect(analytics, { primary: Effect.succeed(analyticsSql) }),
        );
        yield* db.insert(users).values({ name: "Ada", email: "ada@example.com" });
        yield* db.insert(events).values({ name: "signup" });

        expect(yield* db.select({ name: users.name }).from(users)).toEqual([{ name: "Ada" }]);
        expect(yield* db.select({ name: events.name }).from(events)).toEqual([{ name: "signup" }]);
        // Each table landed in its own database.
        expect(
          yield* analyticsSql.unsafe(`SELECT name FROM sqlite_master WHERE name = 'users'`),
        ).toEqual([]);
        expect(
          yield* appSql.unsafe(`SELECT name FROM sqlite_master WHERE name = 'events'`),
        ).toEqual([]);

        // Per-database clients, e.g. for transactions.
        const failed = yield* db.databases.app
          .transaction(
            Effect.gen(function* () {
              yield* db.update(users).set({ name: "Changed" }).all();
              return yield* Effect.fail("boom" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(failed).toBe("boom");
        expect(yield* db.databases.app.select({ name: users.name }).from(users)).toEqual([
          { name: "Ada" },
        ]);
      }),
    ),
  );

  it.live("refuses a database whose name would hide a client member", () =>
    run(
      Effect.gen(function* () {
        const primary = Effect.succeed(yield* memory());
        const members = Record.keys(yield* Client.make(Client.connect(app, { primary })));
        const refused = yield* Effect.filter(members, (name) =>
          Client.make(Client.connect(Database.make(name, { users }), { primary })).pipe(
            Effect.as(false),
            Effect.catchDefect(() => Effect.succeed(true)),
          ),
        );
        expect(refused).toEqual(members.filter((name) => name !== "app"));
      }),
    ),
  );

  it.live("reads from replicas, except in transactions and under Client.primary", () =>
    run(
      Effect.gen(function* () {
        // Two separate in-memory databases stand in for a primary and a lagging replica.
        const primary = yield* memory();
        const replica = yield* memory();
        yield* migrate(app, primary);
        yield* migrate(app, replica);

        const db = yield* Client.make(
          Client.connect(app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(replica)],
          }),
        );
        yield* db.insert(users).values({ name: "Ada", email: "ada@example.com" });
        const names = db.select({ name: users.name }).from(users);

        expect(yield* names).toEqual([]); // the replica has not caught up
        // A raw statement may write, so it never goes to a replica.
        expect(
          yield* db.execute(
            expression`SELECT "name" FROM "users"`,
            Schema.Struct({ name: Schema.String }),
          ),
        ).toHaveLength(1);
        expect(yield* Client.primary(names)).toEqual([{ name: "Ada" }]);
        expect(yield* db.transaction(names)).toEqual([{ name: "Ada" }]);
        // Writes with RETURNING go to the primary too.
        const renamed = yield* db
          .update(users)
          .set({ name: "Ada L." })
          .where(eq(users.id, 1))
          .returning({ name: users.name });
        expect(renamed).toEqual([{ name: "Ada L." }]);
      }),
    ),
  );

  it.live("spreads reads over replicas, round robin", () =>
    run(
      Effect.gen(function* () {
        const primary = yield* memory();
        const replicas = [yield* memory(), yield* memory()];
        yield* Effect.forEach(
          replicas,
          (sql, index) =>
            Effect.andThen(
              migrate(app, sql),
              sql.unsafe(
                `INSERT INTO users (name, email) VALUES ('replica ${index}', 'r${index}@example.com')`,
              ),
            ),
          { concurrency: 1, discard: true },
        );
        const db = yield* Client.make(
          Client.connect(app, {
            primary: Effect.succeed(primary),
            replicas: replicas.map(Effect.succeed),
          }),
        );
        const name = db.select({ name: users.name }).from(users).one();
        const seen = [yield* name, yield* name, yield* name].map((result) => result.name);
        expect(seen).toEqual(["replica 0", "replica 1", "replica 0"]);
      }),
    ),
  );

  it.live("uses the SqlClient in the environment by default", () =>
    Effect.gen(function* () {
      yield* Migrator.apply(app);
      const db = yield* Client.make(app);
      yield* db.insert(users).values({ name: "Ada", email: "ada@example.com" });
      expect(yield* db.select({ n: users.id }).from(users)).toEqual([{ n: 1 }]);
    }).pipe(Effect.provide(Layer.fresh(SqliteClient.layer({ filename: ":memory:" })))),
  );
});

// A client that never connects: Client.make only reads its compiler.
const fake = (dialect: Statement.Dialect, driver: string) =>
  SqlClient.make({
    acquirer: Effect.die("fake client: no connection"),
    compiler: Statement.makeCompiler({
      dialect,
      placeholder: () => "?",
      onIdentifier: (value) => `"${value}"`,
      onRecordUpdate: () => ["", []],
      onCustom: () => ["", []],
    }),
    driver,
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));

const dialectOf = (dialect: Statement.Dialect, driver: string) =>
  Client.make(Client.connect(app, { primary: fake(dialect, driver) })).pipe(
    Effect.map((db) => db.dialect.name),
  );

describe("Client dialect detection", () => {
  it.effect("reads the dialect from the compiler, not the driver name", () =>
    Effect.gen(function* () {
      expect(yield* dialectOf("pg", "acme-postgresql-lookalike")).toBe("postgres");
      expect(yield* dialectOf("pg", "neon-serverless")).toBe("postgres");
      expect(yield* dialectOf("sqlite", "pg-lite-but-sqlite")).toBe("sqlite");
    }),
  );

  it.effect("fails clearly on a dialect effect-orm does not support", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(
        [
          ["mysql", "mysql2"],
          ["mssql", "mssql"],
          ["clickhouse", "clickhouse"],
        ] as const,
        ([dialect, driver]) =>
          Client.make(Client.connect(app, { primary: fake(dialect, driver) })).pipe(
            Effect.flip,
            Effect.map((error) => ({ error, driver })),
          ),
        { concurrency: 1 },
      );
      Array.forEach(failures, ({ error, driver }) => {
        expect(error).toBeInstanceOf(Client.UnsupportedDialectError);
        expect(error).toMatchObject({ _tag: "UnsupportedDialectError", driver });
        expect(error.message).toContain(driver);
      });
    }),
  );

  it.effect("uses an explicit dialect without detecting one", () =>
    Effect.gen(function* () {
      const db = yield* Client.make(
        Client.connect(app, { primary: fake("mysql", "mysql2"), dialect: Dialect.postgres }),
      );
      expect(db.dialect.name).toBe("postgres");
    }),
  );
});
