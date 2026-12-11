/**
 * The Client over real connections: routing between declared databases,
 * read replicas, primary reads in transactions and under readFromPrimary,
 * and dialect detection.
 */
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import { Client, count, Database, eq, Table } from "@effect-orm/core";
import type { BugId } from "../bugs.ts";
import { type Harness, register } from "../harness.ts";
import { makeSchema } from "../schema.ts";

export const client = (h: Harness) => {
  const s = makeSchema(h.columns);
  const c = h.columns;
  const events = Table.make("events", {
    id: c.integer().autoIncrement(),
    name: c.text(),
  });
  const analytics = Database.make("analytics", { events });

  /** These tests open their own databases, so they need no harness connection. */
  const test = <A, E>(
    name: string,
    f: Effect.Effect<A, E, Scope.Scope | Reactivity.Reactivity>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    register(
      h,
      name,
      () =>
        Effect.runPromise(
          Effect.scoped(f).pipe(Effect.provide(Reactivity.layer)) as Effect.Effect<A, unknown>,
        ),
      bugs,
    );

  /** A fresh database, migrated to `database`. */
  const open = (database: Database.AnyDatabase) =>
    Effect.gen(function* () {
      const sql = yield* h.connect;
      yield* h.migrator.apply(database).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      return sql;
    });

  describe("client", () => {
    test(
      "routes each query to the database that declares its table",
      Effect.gen(function* () {
        const appSql = yield* open(s.app);
        const analyticsSql = yield* open(analytics);
        const db = yield* Client.make(
          Client.connect(s.app, { primary: Effect.succeed(appSql) }),
          Client.connect(analytics, { primary: Effect.succeed(analyticsSql) }),
        );
        yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
        yield* db.insert(events).values([{ name: "signup" }, { name: "login" }]);
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 1 });
        expect(yield* db.select({ n: count() }).from(events).one()).toEqual({ n: 2 });
        const inApp = yield* appSql.unsafe<{ n: unknown }>(`SELECT count(*) AS n FROM users`)
          .withoutTransform;
        expect(Number(inApp[0]!.n)).toBe(1);
        // The analytics database has no users table at all.
        const missing = yield* analyticsSql.unsafe(`SELECT count(*) FROM users`).pipe(Effect.flip);
        expect(missing._tag).toBe("SqlError");
      }),
      ["B3"],
    );

    test(
      "per-database clients run transactions on their own primary",
      Effect.gen(function* () {
        const db = yield* Client.make(
          Client.connect(s.app, { primary: open(s.app) }),
          Client.connect(analytics, { primary: open(analytics) }),
        );
        yield* db.databases.analytics
          .transaction(
            Effect.gen(function* () {
              yield* db.insert(events).values({ name: "lost" });
              return yield* Effect.fail("boom");
            }),
          )
          .pipe(Effect.ignore);
        yield* db.databases.app.transaction(
          db.insert(s.users).values({ name: "Ada", email: "a@x" }),
        );
        expect(yield* db.select().from(events)).toEqual([]);
        expect(yield* db.databases.app.select({ n: count() }).from(s.users).one()).toEqual({
          n: 1,
        });
      }),
      ["B3"],
    );

    test(
      "reads go to the replica; writes, transactions and readFromPrimary to the primary",
      Effect.gen(function* () {
        // Two separate databases stand in for a primary and a lagging replica.
        const primary = yield* open(s.app);
        const replica = yield* open(s.app);
        const db = yield* Client.make(
          Client.connect(s.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(replica)],
          }),
        );
        const [ada] = yield* db
          .insert(s.users)
          .values({ name: "Ada", email: "a@x" })
          .returning({ id: s.users.id });
        expect(ada).toEqual({ id: 1 });
        const names = db.select({ name: s.users.name }).from(s.users);
        expect(yield* names).toEqual([]);
        expect(yield* Client.readFromPrimary(names)).toEqual([{ name: "Ada" }]);
        expect(yield* db.transaction(names)).toEqual([{ name: "Ada" }]);
        // Updates and deletes with RETURNING read from the primary.
        const renamed = yield* db
          .update(s.users)
          .set({ name: "Ada L." })
          .where(eq(s.users.id, 1))
          .returning({ name: s.users.name });
        expect(renamed).toEqual([{ name: "Ada L." }]);
        const deleted = yield* db
          .deleteFrom(s.users)
          .where(eq(s.users.id, 1))
          .returning({ name: s.users.name });
        expect(deleted).toEqual([{ name: "Ada L." }]);
      }),
    );

    test(
      "spreads reads over several replicas, round robin",
      Effect.gen(function* () {
        const primary = yield* open(s.app);
        const replicas = [yield* open(s.app), yield* open(s.app), yield* open(s.app)];
        for (const [i, sql] of replicas.entries()) {
          yield* sql.unsafe(`INSERT INTO users (name, email) VALUES ('replica ${i}', 'r${i}@x')`);
        }
        const db = yield* Client.make(
          Client.connect(s.app, {
            primary: Effect.succeed(primary),
            replicas: replicas.map((r) => Effect.succeed(r)),
          }),
        );
        const name = db.select({ name: s.users.name }).from(s.users).one();
        const seen: Array<string> = [];
        for (let i = 0; i < 6; i++) seen.push((yield* name).name);
        expect(seen).toEqual([
          "replica 0",
          "replica 1",
          "replica 2",
          "replica 0",
          "replica 1",
          "replica 2",
        ]);
      }),
    );

    test(
      "detects the dialect from the driver",
      Effect.gen(function* () {
        const sql = yield* open(s.app);
        const db = yield* Client.make(Client.connect(s.app, { primary: Effect.succeed(sql) }));
        expect(db.dialect.name).toBe(h.dialect.name);
      }),
    );

    test(
      "uses the SqlClient in the environment by default",
      Effect.gen(function* () {
        const sql = yield* open(s.app);
        const db = yield* Client.make(s.app).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
        expect(yield* db.select({ id: s.users.id }).from(s.users)).toEqual([{ id: 1 }]);
      }),
    );

    test(
      "refuses a table no connected database declares, at runtime too",
      Effect.gen(function* () {
        const db = yield* Client.make(Client.connect(s.app, { primary: open(s.app) }));
        expect(() => db.select().from(events as never)).toThrow(/not part of/);
      }),
    );

    test(
      "refuses to connect the same database twice",
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Client.make(
            Client.connect(s.app, { primary: open(s.app) }),
            Client.connect(s.app, { primary: open(s.app) }),
          ),
        );
        expect(exit._tag).toBe("Failure");
      }),
    );
  });
};
