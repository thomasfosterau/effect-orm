/**
 * The Client over real connections: routing between declared databases,
 * read replicas, primary reads in transactions and under Client.primary,
 * dialect detection, and the `Client.Service` layers.
 */
import * as Schema from "effect/Schema";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { describe, expect } from "vite-plus/test";
import { Client, count, Database, eq, Query, Table, View } from "@thomasfosterau/effect-orm";
import type { BugId } from "../bugs.ts";
import { ExpectationError, type Harness, register } from "../harness.ts";
import { makeSchema } from "../schema.ts";

export const client = (h: Harness) => {
  const schema = makeSchema(h.columns);
  const columns = h.columns;
  const primaryOf = <D extends Database.AnyDatabase>(database: D) =>
    Layer.effect(SqlClient.SqlClient, open(database));

  const events = Table.make("events", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
  });
  const analytics = Database.make("analytics", { events });

  /** These tests open their own databases, so they need no harness connection. */
  const test = <A, E>(
    name: string,
    effect: Effect.Effect<A, E, Scope.Scope | Reactivity.Reactivity>,
    bugs?: ReadonlyArray<BugId>,
  ) => register(h, name, () => Effect.scoped(effect).pipe(Effect.provide(Reactivity.layer)), bugs);

  /** A fresh database, migrated to `database`. */
  const open = <D extends Database.AnyDatabase>(database: D) =>
    Effect.gen(function* () {
      const sql = yield* h.connect;
      yield* h.migrator.apply(database).pipe(Effect.provideService(SqlClient.SqlClient, sql));

      return sql;
    });

  describe("client", () => {
    test(
      "routes each query to the database that declares its table",
      Effect.gen(function* () {
        const appSql = yield* open(schema.app);
        const analyticsSql = yield* open(analytics);
        const db = yield* Client.make(
          Client.connect(schema.app, { primary: Effect.succeed(appSql) }),
          Client.connect(analytics, { primary: Effect.succeed(analyticsSql) }),
        );
        yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });
        yield* db.insert(events).values([{ name: "signup" }, { name: "login" }]);
        expect(yield* db.select({ n: count() }).from(schema.users).one()).toEqual({ n: 1 });
        expect(yield* db.select({ n: count() }).from(events).one()).toEqual({ n: 2 });
        const inApp = yield* appSql.unsafe<{ n: unknown }>(`SELECT count(*) AS n FROM users`)
          .withoutTransform;
        expect(Number(Array.getUnsafe(inApp, 0).n)).toBe(1);
        // The analytics database has no users table at all.
        const missing = yield* analyticsSql.unsafe(`SELECT count(*) FROM users`).pipe(Effect.flip);
        expect(missing._tag).toBe("SqlError");
      }),
    );

    test(
      "per-database clients run transactions on their own primary",
      Effect.gen(function* () {
        const db = yield* Client.make(
          Client.connect(schema.app, { primary: open(schema.app) }),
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
          db.insert(schema.users).values({ name: "Ada", email: "a@x" }),
        );
        expect(yield* db.select().from(events)).toEqual([]);
        expect(yield* db.databases.app.select({ n: count() }).from(schema.users).one()).toEqual({
          n: 1,
        });
      }),
    );

    test(
      "reads go to the replica; writes, transactions and Client.primary to the primary",
      Effect.gen(function* () {
        // Two separate databases stand in for a primary and a lagging replica.
        const primary = yield* open(schema.app);
        const replica = yield* open(schema.app);
        const db = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(replica)],
          }),
        );
        const [ada] = yield* db
          .insert(schema.users)
          .values({ name: "Ada", email: "a@x" })
          .returning({ id: schema.users.id });
        expect(ada).toEqual({ id: 1 });
        const names = db.select({ name: schema.users.name }).from(schema.users);
        expect(yield* names).toEqual([]);
        expect(yield* Client.primary(names)).toEqual([{ name: "Ada" }]);
        expect(yield* db.transaction(names)).toEqual([{ name: "Ada" }]);
        // Updates and deletes with RETURNING read from the primary.
        const renamed = yield* db
          .update(schema.users)
          .set({ name: "Ada L." })
          .where(eq(schema.users.id, 1))
          .returning({ name: schema.users.name });
        expect(renamed).toEqual([{ name: "Ada L." }]);
        const deleted = yield* db
          .deleteFrom(schema.users)
          .where(eq(schema.users.id, 1))
          .returning({ name: schema.users.name });
        expect(deleted).toEqual([{ name: "Ada L." }]);
      }),
    );

    test(
      "spreads reads over several replicas, round robin",
      Effect.gen(function* () {
        const primary = yield* open(schema.app);
        const replicas = [
          yield* open(schema.app),
          yield* open(schema.app),
          yield* open(schema.app),
        ];
        yield* Effect.forEach(
          replicas,
          (sql, index) =>
            sql.unsafe(
              `INSERT INTO users (name, email) VALUES ('replica ${index}', 'r${index}@x')`,
            ),
          { concurrency: 1, discard: true },
        );
        const db = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: replicas.map((sqlClient) => Effect.succeed(sqlClient)),
          }),
        );
        const name = db.select({ name: schema.users.name }).from(schema.users).one();
        const seen = yield* Effect.replicateEffect(
          Effect.map(name, (result) => result.name),
          6,
          { concurrency: 1 },
        );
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
      "a replica that fails to connect sits out; its reads go to the next replica, then the primary",
      Effect.gen(function* () {
        const primary = yield* open(schema.app);
        const good = yield* open(schema.app);
        yield* primary.unsafe(`INSERT INTO users (name, email) VALUES ('primary', 'p@x')`);
        yield* good.unsafe(`INSERT INTO users (name, email) VALUES ('replica', 'r@x')`);
        let attempts = 0;
        // A replica whose every statement fails to connect.
        const down = new Proxy(good, {
          apply: () => {
            attempts++;
            const error = new SqlError.SqlError({
              reason: new SqlError.ConnectionError({ cause: "down", message: "down" }),
            });
            return { withoutTransform: Effect.fail(error) };
          },
        });
        const name = (db: Client.Client<typeof schema.app>) =>
          db.select({ name: schema.users.name }).from(schema.users).one();

        const db = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(down), Effect.succeed(good)],
          }),
        );
        const seen = yield* Effect.replicateEffect(
          Effect.map(name(db), (result) => result.name),
          4,
          { concurrency: 1 },
        );
        expect(seen).toEqual(["replica", "replica", "replica", "replica"]);
        // Tried once, then left out of the rotation while it rests.
        expect(attempts).toBe(1);

        // With no rest, it is tried again on its turn.
        const flaky = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(down), Effect.succeed(good)],
          }),
        );
        attempts = 0;
        const rows = yield* Effect.replicateEffect(
          name(flaky).pipe(Effect.provideService(Client.ReplicaRetryAfter, Duration.zero)),
          3,
          { concurrency: 1 },
        );
        expect(rows.map((row) => row.name)).toEqual(["replica", "replica", "replica"]);
        expect(attempts).toBe(3);

        // Every replica down: the primary serves the read.
        const allDown = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(down), Effect.succeed(down)],
          }),
        );
        expect((yield* name(allDown)).name).toBe("primary");

        // Other errors are not retried elsewhere.
        const broken = new Proxy(good, {
          apply: () => ({
            withoutTransform: Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.SqlSyntaxError({
                  cause: "syntax",
                  message: "syntax",
                }),
              }),
            ),
          }),
        });
        const strict = yield* Client.make(
          Client.connect(schema.app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(broken)],
          }),
        );
        const failed = yield* name(strict).pipe(Effect.flip);
        expect(failed._tag).toBe("SqlError");
      }),
    );

    test(
      "detects the dialect from the driver",
      Effect.gen(function* () {
        const sql = yield* open(schema.app);
        const db = yield* Client.make(Client.connect(schema.app, { primary: Effect.succeed(sql) }));
        expect(db.dialect.name).toBe(h.dialect.name);
      }),
    );

    test(
      "uses the SqlClient in the environment by default",
      Effect.gen(function* () {
        const sql = yield* open(schema.app);
        const db = yield* Client.make(schema.app).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });
        expect(yield* db.select({ id: schema.users.id }).from(schema.users)).toEqual([{ id: 1 }]);
      }),
    );

    test(
      "refuses a table no connected database declares, at runtime too",
      Effect.gen(function* () {
        const db = yield* Client.make(Client.connect(schema.app, { primary: open(schema.app) }));
        // @ts-expect-error no connected database declares events: the client checks at run time too.
        expect(() => db.select().from(events)).toThrow(/not part of/);
      }),
    );

    test(
      "a subquery runs on the client that reads it, wherever it was built",
      Effect.gen(function* () {
        const firstClient = yield* Client.make(
          Client.connect(schema.app, { primary: open(schema.app) }),
        );
        const secondClient = yield* Client.make(
          Client.connect(schema.app, { primary: open(schema.app) }),
        );
        yield* firstClient.insert(schema.users).values({ name: "Ada", email: "a@x" });
        yield* secondClient.insert(schema.users).values({ name: "Bea", email: "b@x" });
        const fromA = firstClient
          .select({ name: schema.users.name })
          .from(schema.users)
          .as("named");
        const unbound = Query.unbound
          .select({ name: schema.users.name })
          .from(schema.users)
          .as("named");
        expect(yield* secondClient.select().from(fromA)).toEqual([{ name: "Bea" }]);
        expect(yield* secondClient.select().from(unbound)).toEqual([{ name: "Bea" }]);
        expect(yield* firstClient.select().from(unbound)).toEqual([{ name: "Ada" }]);
      }),
    );

    test(
      "a subquery routes to the database of the tables it reads",
      Effect.gen(function* () {
        const db = yield* Client.make(
          Client.connect(schema.app, { primary: open(schema.app) }),
          Client.connect(analytics, { primary: open(analytics) }),
        );
        yield* db.insert(events).values([{ name: "signup" }, { name: "login" }]);
        const recent = Query.unbound
          .select({ name: events.name })
          .from(events)
          .where(eq(events.name, "login"))
          .as("recent");
        expect(yield* db.select().from(recent)).toEqual([{ name: "login" }]);
        // SAFETY: the call must throw at run time for a table of another database, which the types
        // would refuse.
        expect(() => db.databases.app.select().from(recent as never)).toThrow(
          /not part of database "app"/,
        );
      }),
    );

    test(
      "refuses to connect the same database twice",
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Client.make(
            Client.connect(schema.app, { primary: open(schema.app) }),
            Client.connect(schema.app, { primary: open(schema.app) }),
          ),
        );
        expect(exit._tag).toBe("Failure");
      }),
    );
  });

  describe("Client.Service", () => {
    class Db extends Client.Service<Db>()("test/Db", [schema.app, analytics]) {}
    const countUsers = Effect.fn("countUsers")(function* () {
      const db = yield* Db;
      return yield* db.select({ n: count() }).from(schema.users).one();
    });

    test(
      "a transaction on the SqlClient from Db.layer covers builder queries",
      Effect.gen(function* () {
        const db = yield* Db;
        const sql = yield* SqlClient.SqlClient;
        expect(sql).toBe(db.app.sql);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.insert(schema.users).values({ name: "lost", email: "l@x" });
              return yield* Effect.fail("boom");
            }),
          )
          .pipe(Effect.ignore);
        expect(yield* countUsers()).toEqual({ n: 0 });
        yield* sql.withTransaction(db.insert(schema.users).values({ name: "Ada", email: "a@x" }));
        expect(yield* countUsers()).toEqual({ n: 1 });
        // Another database's queries are not covered: they run on its own primary.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.insert(events).values({ name: "kept" });
              return yield* Effect.fail("boom");
            }),
          )
          .pipe(Effect.ignore);
        expect(yield* db.select({ name: events.name }).from(events)).toEqual([{ name: "kept" }]);
      }).pipe(
        Effect.provide(Db.layer({ app: primaryOf(schema.app), analytics: primaryOf(analytics) })),
      ),
    );

    test(
      "db.<name> runs on that database; builders route by table",
      Effect.gen(function* () {
        const db = yield* Db;
        yield* db.analytics.transaction(db.insert(events).values({ name: "signup" }));
        yield* db.app.insert(schema.users).values({ name: "Ada", email: "a@x" });
        expect(yield* db.analytics.select({ n: count() }).from(events).one()).toEqual({ n: 1 });
        expect(yield* countUsers()).toEqual({ n: 1 });
        expect(db.app.database).toBe(schema.app);
        expect(db.app.dialect.name).toBe(h.dialect.name);
        expect(db.databases.analytics).toBe(db.analytics);
        expect(Db.databases).toEqual([schema.app, analytics]);
      }).pipe(
        Effect.provide(Db.layer({ app: primaryOf(schema.app), analytics: primaryOf(analytics) })),
      ),
    );

    test(
      "Db.layer connects read replicas",
      Effect.gen(function* () {
        const replica = yield* open(schema.app);
        yield* replica.unsafe(`INSERT INTO users (name, email) VALUES ('replica', 'r@x')`);
        const names = Effect.fn("names")(function* () {
          const db = yield* Db;
          yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });

          return {
            replica: yield* db.select({ name: schema.users.name }).from(schema.users),
            primary: yield* db.app.transaction(
              db.select({ name: schema.users.name }).from(schema.users),
            ),
          };
        });
        const live = Db.layer({
          app: {
            primary: primaryOf(schema.app),
            replicas: [Layer.succeed(SqlClient.SqlClient, replica)],
          },
          analytics: primaryOf(analytics),
        });
        expect(yield* names().pipe(Effect.provide(live))).toEqual({
          replica: [{ name: "replica" }],
          primary: [{ name: "Ada" }],
        });
      }),
    );

    test(
      "Db.layerFromEnv shares the environment's SqlClient and its transactions",
      Effect.gen(function* () {
        class AppDb extends Client.Service<AppDb>()("test/AppDb", [schema.app]) {}
        const sql = yield* open(schema.app);
        yield* Effect.gen(function* () {
          const db = yield* AppDb;
          expect(db.sql).toBe(sql);
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* db.insert(schema.users).values({ name: "lost", email: "l@x" });
                return yield* Effect.fail("boom");
              }),
            )
            .pipe(Effect.ignore);
          expect(yield* db.select({ n: count() }).from(schema.users).one()).toEqual({ n: 0 });
        }).pipe(
          Effect.provide(AppDb.layerFromEnv),
          Effect.provideService(SqlClient.SqlClient, sql),
        );
      }),
    );

    test(
      "refuses a database named like a client property",
      Effect.gen(function* () {
        const select = Database.make("select", { events });
        const exit = yield* Effect.exit(
          Client.make(Client.connect(select, { primary: open(select) })),
        );
        expect(exit._tag).toBe("Failure");
      }),
    );
  });

  describe("read your writes", () => {
    const userNames = View.make("user_names", (queryBuilders) =>
      queryBuilders.select({ name: schema.users.name }).from(schema.users),
    );
    const appWithView = Database.make("app", { ...schema.app.tables, userNames });

    /** A primary and a replica that never catches up: what a read sees says where it ran. */
    const replicated = Effect.fn("replicated")(function* () {
      const primary = yield* open(appWithView);
      const replica = yield* open(appWithView);
      yield* replica.unsafe(`INSERT INTO users (name, email) VALUES ('replica', 'r@x')`);
      yield* replica.unsafe(`INSERT INTO posts (author_id, title) VALUES (1, 'replica post')`);
      const db = yield* Client.make(
        Client.connect(appWithView, {
          primary: Effect.succeed(primary),
          replicas: [Effect.succeed(replica)],
        }),
      );

      return db;
    });

    test(
      "inside a request, reads of a written table go to the primary; other tables stay on replicas",
      Effect.gen(function* () {
        const db = yield* replicated();
        const users = db.select({ name: schema.users.name }).from(schema.users);
        const posts = db.select({ title: schema.posts.title }).from(schema.posts);
        yield* Client.request(
          Effect.gen(function* () {
            expect(yield* users).toEqual([{ name: "replica" }]);
            yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });
            expect(yield* users).toEqual([{ name: "Ada" }]);
            // Joins and views count every table they read.
            expect(
              yield* db
                .select({ name: schema.users.name })
                .from(schema.posts)
                .leftJoin(schema.users, eq(schema.posts.authorId, schema.users.id)),
            ).toEqual([]);
            expect(yield* db.select().from(userNames)).toEqual([{ name: "Ada" }]);
            expect(yield* posts).toEqual([{ title: "replica post" }]);
          }),
        );
        // A new request starts clean.
        expect(yield* Client.request(users)).toEqual([{ name: "replica" }]);
      }),
    );

    test(
      "a write counts once its transaction commits; a rolled-back write does not",
      Effect.gen(function* () {
        const db = yield* replicated();
        const users = db.select({ name: schema.users.name }).from(schema.users);
        const seen = yield* Client.request(
          Effect.gen(function* () {
            yield* db
              .transaction(
                Effect.gen(function* () {
                  yield* db.insert(schema.users).values({ name: "lost", email: "l@x" });
                  return yield* Effect.fail("boom");
                }),
              )
              .pipe(Effect.ignore);
            const afterRollback = yield* users;
            yield* db.transaction(db.insert(schema.users).values({ name: "Ada", email: "a@x" }));

            return { afterRollback, afterCommit: yield* users };
          }),
        );
        expect(seen).toEqual({
          afterRollback: [{ name: "replica" }],
          afterCommit: [{ name: "Ada" }],
        });
      }),
    );

    test(
      "outside a request, writes are not tracked",
      Effect.gen(function* () {
        const db = yield* replicated();
        yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });
        expect(yield* db.select({ name: schema.users.name }).from(schema.users)).toEqual([
          { name: "replica" },
        ]);
      }),
    );

    test(
      "a write in a forked fiber counts for the request; nested requests join it",
      Effect.gen(function* () {
        const db = yield* replicated();
        const users = db.select({ name: schema.users.name }).from(schema.users);
        const seen = yield* Client.request(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              Client.request(
                Effect.asVoid(
                  db.update(schema.users).set({ name: "x" }).where(eq(schema.users.id, 99)),
                ),
              ),
            );
            yield* Fiber.join(fiber);
            return yield* users;
          }),
        );
        expect(seen).toEqual([]);
      }),
    );

    test(
      ".primary() and Client.primary read from the primary",
      Effect.gen(function* () {
        const db = yield* replicated();
        const users = db.select({ name: schema.users.name }).from(schema.users);
        expect(yield* users).toEqual([{ name: "replica" }]);
        expect(yield* users.primary()).toEqual([]);
        expect(yield* users.primary().one().pipe(Effect.flip)).toMatchObject({
          _tag: "NoSuchElementError",
        });
        expect(yield* Client.primary(users)).toEqual([]);
      }),
    );

    test(
      "Client.middleware makes each HTTP request a request",
      Effect.gen(function* () {
        const primary = yield* open(appWithView);
        const replica = yield* open(appWithView);
        yield* replica.unsafe(`INSERT INTO users (name, email) VALUES ('replica', 'r@x')`);
        class Db extends Client.Service<Db>()("test/HttpDb", [appWithView]) {}
        const db = Context.get(
          yield* Layer.build(
            Db.layer({
              app: {
                primary: Layer.succeed(SqlClient.SqlClient, primary),
                replicas: [Layer.succeed(SqlClient.SqlClient, replica)],
              },
            }),
          ),
          Db,
        );
        const route = HttpRouter.add(
          "POST",
          "/users",
          Effect.gen(function* () {
            yield* db.insert(schema.users).values({ name: "Ada", email: "a@x" });
            const names = yield* db.select({ name: schema.users.name }).from(schema.users);

            return HttpServerResponse.jsonUnsafe(names);
          }).pipe(Effect.orDie),
        );
        const app = Layer.mergeAll(route, Db.middleware);
        const body = yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
          ({ handler }) =>
            Effect.tryPromise({
              try: async () => {
                const response = await handler(
                  new Request("http://localhost/users", { method: "POST" }),
                );
                return response.text();
              },
              catch: (cause) => new ExpectationError({ message: String(cause) }),
            }),
          ({ dispose }) =>
            Effect.tryPromise({
              try: dispose,
              catch: (cause) => new ExpectationError({ message: String(cause) }),
            }).pipe(Effect.orDie),
        );
        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).toEqual([
          { name: "Ada" },
        ]);
      }),
    );
  });
};
