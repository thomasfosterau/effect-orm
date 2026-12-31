import * as Array from "effect/Array";
/**
 * Repositories (`Repository.make`): CRUD by primary key, soft deletes,
 * joining transactions, and routing to replicas and the right database.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as Model from "effect/schema/Model";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlModel from "effect/sql/SqlModel";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Database, eq, Repository, Table } from "@thomasfosterau/effect-orm";
import { type Env, type Harness, register, setup, test as registerTest } from "../harness.ts";
import * as Record from "effect/Record";

/** Run `effect`, counting the SELECT statements it sends. */
const countingSelects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = yield* Effect.tracer;
    let selects = 0;
    const tracer = Tracer.make({
      span(options) {
        if (/^SELECT\b/.test(options.name)) selects++;
        return base.span(options);
      },
      context: base.context,
    });
    const result = yield* Effect.withTracer(effect, tracer);

    return { result, selects };
  });

/** Count the invalidations of each key, synchronously as they happen. */
const listen = (...keys: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const reactivity = yield* Reactivity.Reactivity;
    const counts: globalThis.Record<string, number> = Record.fromEntries(
      keys.map((key) => [key, 0]),
    );
    yield* Effect.forEach(
      keys,
      (key) => {
        const cancel = reactivity.registerUnsafe([key], () => {
          counts[key] = (counts[key] ?? 0) + 1;
        });
        return Effect.addFinalizer(() => Effect.sync(cancel));
      },
      { concurrency: 1, discard: true },
    );

    return counts;
  });

export const repository = (h: Harness) => {
  const columns = h.columns;
  const accounts = Table.make("accounts", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
    email: columns.text().unique(),
    plan: columns.literals(["free", "pro"]).default("free"),
    deletedAt: columns.timestamp().named("deleted_at").nullable(),
  });
  const notes = Table.make("notes", {
    slug: columns.text().primaryKey(),
    body: columns.text(),
  });
  const events = Table.make("events", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
  });
  const app = Database.make("app", { accounts, notes });
  const analytics = Database.make("analytics", { events });

  const test = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
  ) => registerTest(h, name, () => Effect.flatMap(setup(h, app), transform));

  /** For tests that open their own databases. */
  const testOwn = <A, E>(
    name: string,
    effect: Effect.Effect<A, E, Scope.Scope | Reactivity.Reactivity>,
  ) => register(h, name, () => Effect.scoped(effect).pipe(Effect.provide(Reactivity.layer)));

  const open = <D extends Database.AnyDatabase>(database: D) =>
    Effect.gen(function* () {
      const sql = yield* h.connect;
      yield* h.migrator.apply(database).pipe(Effect.provideService(SqlClient.SqlClient, sql));

      return sql;
    });

  describe("repository", () => {
    test("insert returns the stored row, with defaults and generated id", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
        expect(ada).toEqual({
          id: 1,
          name: "Ada",
          email: "a@x",
          plan: "free",
          deletedAt: Option.none(),
        });
        yield* Accounts.insertVoid({ name: "Bob", email: "b@x", plan: "pro" });
        expect((yield* Accounts.findById(2)).plan).toBe("pro");
      }));

    test("findById fails with NoSuchElementError; findByIdOption returns None", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        const error = yield* Effect.flip(Accounts.findById(42));
        expect(error._tag).toBe("NoSuchElementError");
        expect(yield* Accounts.findByIdOption(42)).toEqual(Option.none());
        const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
        expect(yield* Accounts.findByIdOption(ada.id)).toEqual(Option.some(ada));
      }));

    test("update changes only the given columns and returns the row", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
        const updated = yield* Accounts.update({ id: ada.id, name: "Ada L." });
        expect(updated).toEqual({ ...ada, name: "Ada L." });
        yield* Accounts.updateVoid({ id: ada.id, plan: "pro" });
        expect(yield* Accounts.findById(ada.id)).toEqual({ ...ada, name: "Ada L.", plan: "pro" });
        // Nothing to set: reads the row back.
        expect(yield* Accounts.update({ id: ada.id })).toEqual(yield* Accounts.findById(ada.id));
      }));

    test("update of a missing row fails with NoSuchElementError", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        // Only the UPDATE runs; the error names the SELECT that would find the row.
        const { result: error, selects } = yield* countingSelects(
          Effect.flip(Accounts.update({ id: 7, name: "x" })),
        );
        expect(error._tag).toBe("NoSuchElementError");
        expect(selects).toBe(0);
        const viaOne = yield* Effect.flip(
          db.select().from(accounts).where(eq(accounts.id, 7)).one(),
        );
        expect(error.message).toBe(viaOne.message);
        expect((yield* Effect.flip(Accounts.update({ id: 7 })))._tag).toBe("NoSuchElementError");
        yield* Accounts.updateVoid({ id: 7, name: "x" });
      }));

    test("delete removes the row", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
        const bob = yield* Accounts.insert({ name: "Bob", email: "b@x" });
        yield* Accounts.delete(ada.id);
        expect(yield* db.select({ id: accounts.id }).from(accounts)).toEqual([{ id: bob.id }]);
      }));

    test("works with a non-generated primary key", (db) =>
      Effect.gen(function* () {
        const Notes = Repository.make(db, notes);
        yield* Notes.insert({ slug: "hello", body: "world" });
        expect(yield* Notes.update({ slug: "hello", body: "there" })).toEqual({
          slug: "hello",
          body: "there",
        });
        yield* Notes.delete("hello");
        expect(yield* Notes.findByIdOption("hello")).toEqual(Option.none());
      }));

    test("soft delete stamps the column and hides the row", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts, { softDelete: accounts.deletedAt });
        const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
        const before = yield* DateTime.now;
        yield* Accounts.delete(ada.id);
        const [row] = yield* db.select().from(accounts);
        assert.isDefined(row);
        expect(Option.isSome(row.deletedAt)).toBe(true);
        expect(
          DateTime.toEpochMillis(yield* Effect.fromOption(row.deletedAt)),
        ).toBeGreaterThanOrEqual(DateTime.toEpochMillis(before) - 1000);
        expect(yield* Accounts.findByIdOption(ada.id)).toEqual(Option.none());
        expect((yield* Effect.flip(Accounts.findById(ada.id)))._tag).toBe("NoSuchElementError");
        expect((yield* Effect.flip(Accounts.update({ id: ada.id, name: "x" })))._tag).toBe(
          "NoSuchElementError",
        );
        // Deleting again leaves the first timestamp alone.
        yield* Accounts.delete(ada.id);
        expect(Array.getUnsafe(yield* db.select().from(accounts), 0).deletedAt).toEqual(
          row.deletedAt,
        );
      }));

    test("unique violations surface as UniqueViolation", (db) =>
      Effect.gen(function* () {
        const Accounts = Repository.make(db, accounts);
        yield* Accounts.insert({ name: "Ada", email: "a@x" });
        const error = yield* Effect.flip(Accounts.insert({ name: "Ada 2", email: "a@x" }));
        expect(error._tag).toBe("UniqueViolation");
      }));

    describe("transactions", () => {
      test("an insert followed by a failure is rolled back", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const exit = yield* Effect.exit(
            db.transaction(
              Effect.gen(function* () {
                yield* Accounts.insert({ name: "Ada", email: "a@x" });
                yield* Accounts.update({ id: 1, plan: "pro" });
                return yield* Effect.fail("boom" as const);
              }),
            ),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(yield* db.select().from(accounts)).toEqual([]);
        }));

      test("reads inside the transaction see its writes; commit keeps them", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const seen = yield* db.transaction(
            Effect.gen(function* () {
              const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
              yield* Accounts.update({ id: ada.id, name: "Ada L." });
              return yield* Accounts.findById(ada.id);
            }),
          );
          expect(seen.name).toBe("Ada L.");
          expect(yield* Accounts.findById(seen.id)).toEqual(seen);
        }));

      test("joins sql.withTransaction on the same SqlClient", (db) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const Accounts = Repository.make(db, accounts);
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Accounts.insert({ name: "Ada", email: "a@x" });
                return yield* Effect.fail("boom" as const);
              }),
            )
            .pipe(Effect.ignore);
          expect(yield* Accounts.findByIdOption(1)).toEqual(Option.none());
        }));

      test("a nested transaction rolls back only its own repository writes", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          yield* db.transaction(
            Effect.gen(function* () {
              yield* Accounts.insert({ name: "Outer", email: "o@x" });
              yield* db
                .transaction(
                  Effect.gen(function* () {
                    yield* Accounts.insert({ name: "Inner", email: "i@x" });
                    return yield* Effect.fail("inner" as const);
                  }),
                )
                .pipe(Effect.ignore);
            }),
          );
          const names = yield* db.select({ name: accounts.name }).from(accounts);
          expect(names).toEqual([{ name: "Outer" }]);
        }));
    });

    describe("batched findById", () => {
      test("concurrent findById calls share one query", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
          const bob = yield* Accounts.insert({ name: "Bob", email: "b@x" });
          const { result, selects } = yield* countingSelects(
            Effect.forEach([bob.id, ada.id, bob.id], (id) => Accounts.findById(id), {
              concurrency: "unbounded",
            }),
          );
          expect(result).toEqual([bob, ada, bob]);
          expect(selects).toBe(1);
        }));

      test("a missing id fails only its own caller", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
          const { result, selects } = yield* countingSelects(
            Effect.all(
              [
                Accounts.findById(ada.id),
                Effect.flip(Accounts.findById(99)),
                Accounts.findByIdOption(98),
              ],
              { concurrency: "unbounded" },
            ),
          );
          expect(result[0]).toEqual(ada);
          expect(result[1]._tag).toBe("NoSuchElementError");
          expect(result[2]).toEqual(Option.none());
          expect(selects).toBe(1);
        }));

      test("soft-deleted rows stay hidden in a batch", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts, { softDelete: accounts.deletedAt });
          const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
          const bob = yield* Accounts.insert({ name: "Bob", email: "b@x" });
          yield* Accounts.delete(bob.id);
          const { result, selects } = yield* countingSelects(
            Effect.forEach([ada.id, bob.id], (id) => Accounts.findByIdOption(id), {
              concurrency: "unbounded",
            }),
          );
          expect(result).toEqual([Option.some(ada), Option.none()]);
          expect(selects).toBe(1);
        }));

      test("batchSize splits large batches", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts, { batchSize: 2 });
          yield* Effect.forEach(
            [1, 2, 3, 4, 5],
            (index) => Accounts.insertVoid({ name: `u${index}`, email: `${index}@x` }),
            { concurrency: 1, discard: true },
          );
          const { result, selects } = yield* countingSelects(
            Effect.forEach([1, 2, 3, 4, 5], (id) => Accounts.findById(id), {
              concurrency: "unbounded",
            }),
          );
          expect(result.map((value) => value.name)).toEqual(["u1", "u2", "u3", "u4", "u5"]);
          expect(selects).toBe(3);
        }));

      test("inside a transaction, a batch sees the transaction's writes", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const names = yield* db.transaction(
            Effect.gen(function* () {
              yield* Accounts.insert({ name: "Ada", email: "a@x" });
              yield* Accounts.insert({ name: "Bob", email: "b@x" });
              const rows = yield* Effect.forEach([1, 2], (id) => Accounts.findById(id), {
                concurrency: "unbounded",
              });

              return rows.map((row) => row.name);
            }),
          );
          expect(names).toEqual(["Ada", "Bob"]);
        }));
    });

    describe("reactivity", () => {
      test("reactiveById follows one row through insert, update and soft delete", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts, { softDelete: accounts.deletedAt });
          const rows = yield* Accounts.reactiveById(1).pipe(
            Stream.toQueue({ capacity: "unbounded" }),
          );
          expect(yield* Queue.take(rows)).toEqual(Option.none());
          // A generated id still reaches the row's listeners, through RETURNING.
          const ada = yield* Accounts.insert({ name: "Ada", email: "a@x" });
          expect(yield* Queue.take(rows)).toEqual(Option.some(ada));
          yield* Accounts.update({ id: 1, name: "Ada L." });
          expect(Option.map(yield* Queue.take(rows), (result) => result.name)).toEqual(
            Option.some("Ada L."),
          );
          yield* Accounts.delete(1);
          expect(yield* Queue.take(rows)).toEqual(Option.none());
        }));

      test("writes invalidate the table and only the rows they touch", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const counts = yield* listen("accounts", "accounts:1", "accounts:2");
          yield* Accounts.insert({ name: "Ada", email: "a@x" });
          yield* Accounts.insertVoid({ id: 2, name: "Bob", email: "b@x" });
          expect(counts).toEqual({ accounts: 2, "accounts:1": 1, "accounts:2": 1 });
          yield* Accounts.update({ id: 1, name: "Ada L." });
          yield* Accounts.updateVoid({ id: 1, plan: "pro" });
          yield* Accounts.delete(1);
          expect(counts).toEqual({ accounts: 5, "accounts:1": 4, "accounts:2": 1 });
        }));

      test("a reactive select over the table re-runs after repository writes", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const names = yield* db.select({ name: accounts.name }).from(accounts).reactiveMailbox();
          expect(yield* Queue.take(names)).toEqual([]);
          yield* Accounts.insert({ name: "Ada", email: "a@x" });
          expect(yield* Queue.take(names)).toEqual([{ name: "Ada" }]);
          yield* Accounts.delete(1);
          expect(yield* Queue.take(names)).toEqual([]);
        }));

      test("inside a transaction, invalidation waits for the commit and is dropped on rollback", (db) =>
        Effect.gen(function* () {
          const Accounts = Repository.make(db, accounts);
          const counts = yield* listen("accounts:1");
          yield* db
            .transaction(
              Effect.gen(function* () {
                yield* Accounts.insert({ name: "Ada", email: "a@x" });
                return yield* Effect.fail("rollback" as const);
              }),
            )
            .pipe(Effect.ignore);
          expect(counts["accounts:1"]).toBe(0);
          yield* db.transaction(
            Effect.gen(function* () {
              yield* Accounts.insert({ id: 1, name: "Ada", email: "a@x" });
              yield* Accounts.update({ id: 1, name: "Ada L." });
              expect(counts["accounts:1"]).toBe(0);
            }),
          );
          expect(counts["accounts:1"]).toBe(2);
        }));
    });

    testOwn(
      "reads go to a replica, and to the primary inside a transaction",
      Effect.gen(function* () {
        const primary = yield* open(app);
        const replica = yield* open(app);
        yield* replica.unsafe(`INSERT INTO accounts (name, email) VALUES ('On replica', 'r@x')`);
        const db = yield* Client.make(
          Client.connect(app, {
            primary: Effect.succeed(primary),
            replicas: [Effect.succeed(replica)],
          }),
        );
        const Accounts = Repository.make(db, accounts);
        const written = yield* Accounts.insert({ name: "On primary", email: "p@x" });
        expect(written.name).toBe("On primary");
        expect((yield* Accounts.findById(1)).name).toBe("On replica");
        const inside = yield* db.transaction(Accounts.findById(1));
        expect(inside.name).toBe("On primary");
      }),
    );

    testOwn(
      "runs on the database that declares the table",
      Effect.gen(function* () {
        const appSql = yield* open(app);
        const analyticsSql = yield* open(analytics);
        const db = yield* Client.make(
          Client.connect(app, { primary: Effect.succeed(appSql) }),
          Client.connect(analytics, { primary: Effect.succeed(analyticsSql) }),
        );
        const Events = Repository.make(db, events);
        const Accounts = Repository.make(db.databases.app, accounts);
        yield* Events.insert({ name: "signup" });
        yield* Accounts.insert({ name: "Ada", email: "a@x" });
        const rows = yield* analyticsSql.unsafe<{ name: string }>("SELECT name FROM events");
        expect(rows.map((row) => row.name)).toEqual(["signup"]);
        const accountRows = yield* appSql.unsafe<{ name: string }>("SELECT name FROM accounts");
        expect(accountRows.map((accountRow) => accountRow.name)).toEqual(["Ada"]);
      }),
    );
  });

  describe("effect/schema Model bridge", () => {
    // SqlModel reads and writes columns by field name, so here every column
    // is named as its key (or the SqlClient would need name transforms).
    const members = Table.make("members", {
      id: columns.integer().autoIncrement(),
      name: columns.text(),
      email: columns.text().unique(),
      plan: columns.literals(["free", "pro"]).default("free"),
      leftAt: columns.timestamp().nullable(),
    });
    const club = Database.make("club", members);
    class Account extends Model.Class<Account>("Account")(Table.modelFields(members)) {}

    registerTest(h, "Table.modelFields: a Model for SqlModel.makeRepository", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, club);
        const repo = yield* SqlModel.makeRepository(Account, {
          tableName: "members",
          spanPrefix: "Account",
          idColumn: "id",
        });
        // Defaulted and nullable columns are optional on insert.
        expectTypeOf<(typeof Account)["insert"]["Type"]>().toEqualTypeOf<{
          readonly name: string;
          readonly email: string;
          readonly id?: number;
          readonly plan?: "free" | "pro";
          readonly leftAt?: Option.Option<DateTime.Utc>;
        }>();
        const ada = yield* repo.insert(Account.insert.make({ name: "Ada", email: "a@x" }));
        expect(ada).toBeInstanceOf(Account);
        expect([ada.name, ada.plan, ada.leftAt]).toEqual(["Ada", "free", Option.none()]);
        const renamed = yield* repo.update(
          Account.update.make({
            id: ada.id,
            name: "Ada L.",
            email: ada.email,
            plan: ada.plan,
            leftAt: Option.none(),
          }),
        );
        expect(renamed.name).toBe("Ada L.");
        // The same rows, through effect-orm.
        const Members = Repository.make(db, members);
        expect((yield* Members.findById(ada.id)).name).toBe("Ada L.");
        expect((yield* repo.findById(ada.id)).email).toBe("a@x");
      }),
    );

    test("Table.jsonSchema and the json variants encode to JSON", () =>
      Effect.gen(function* () {
        const row: Table.Select<typeof members> = {
          id: 1,
          name: "Ada",
          email: "a@x",
          plan: "pro",
          leftAt: Option.some(DateTime.makeUnsafe("2026-12-01T00:00:00Z")),
        };
        const json = yield* Schema.encodeEffect(Table.jsonSchema(members))(row);
        expect(json).toEqual({ ...row, leftAt: "2026-12-01T00:00:00.000Z" });
        expect(yield* Schema.decodeEffect(Account.json)(json)).toEqual(row);
        // jsonCreate: what an HTTP API takes to create one.
        expect(
          yield* Schema.decodeEffect(Account.jsonCreate)({ name: "Bob", email: "b@x" }),
        ).toEqual({ name: "Bob", email: "b@x" });
      }));
  });
};
