import * as Array from "effect/Array";
import * as Option from "effect/Option";
/**
 * Transaction options (isolation level, access mode, deferrable on
 * Postgres; locking behavior on SQLite), the retry pattern for
 * serialization failures, and `db.batch`.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import { describe, expect } from "vite-plus/test";
import { Client, count, eq } from "@thomasfosterau/effect-orm";
import { ExpectationError, type Harness, rawQuery } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Predicate from "effect/Predicate";

/** The defect an effect died with. */
const defect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit))
      return Effect.die(new ExpectationError({ message: "Expected a defect, got a success" }));
    const die = Cause.findDefect(exit.cause);
    return Result.isSuccess(die)
      ? Effect.succeed(die.success)
      : Effect.die(
          new ExpectationError({ message: `Expected a defect, got ${Cause.pretty(exit.cause)}` }),
        );
  });

export const transactionOptions = (h: Harness) => {
  const { test, seeded } = fixture(h);
  const isPostgres = h.dialect.name === "postgres";

  describe("transaction options", () => {
    describe.runIf(isPostgres)("on Postgres", () => {
      test("isolationLevel goes into BEGIN", (db) => {
        const level = (options?: Client.TransactionOptions) =>
          db.transaction(
            rawQuery<{ level: string }>("SELECT current_setting('transaction_isolation') AS level"),
            options,
          );
        return Effect.gen(function* () {
          expect(yield* level()).toEqual([{ level: "read committed" }]);
          expect(yield* level({ isolationLevel: "repeatable read" })).toEqual([
            { level: "repeatable read" },
          ]);
          expect(yield* level({ isolationLevel: "serializable" })).toEqual([
            { level: "serializable" },
          ]);
        });
      });

      test("accessMode read only rejects writes", (db, state) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            db.transaction(db.insert(state.users).values({ name: "Ada", email: "a@x" }), {
              accessMode: "read only",
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(yield* db.select().from(state.users)).toEqual([]);
        }));

      test("serializable, read only, deferrable together", (db) =>
        Effect.gen(function* () {
          const rows = yield* db.transaction(
            rawQuery<{ iso: string; ro: string; d: string }>(
              `SELECT current_setting('transaction_isolation') AS iso,
                      current_setting('transaction_read_only') AS ro,
                      current_setting('transaction_deferrable') AS d`,
            ),
            { isolationLevel: "serializable", accessMode: "read only", deferrable: true },
          );
          expect(rows).toEqual([{ iso: "serializable", ro: "on", d: "on" }]);
        }));

      test("a SQLite-only option is a defect", (db) =>
        Effect.gen(function* () {
          const error = yield* defect(db.transaction(Effect.void, { behavior: "exclusive" }));
          expect(error).toBeInstanceOf(Client.TransactionOptionsError);
        }));
    });
    describe.skipIf(isPostgres)("not on Postgres", () => {
      test("behavior picks the BEGIN and commits", (db, state) =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            ["deferred", "immediate", "exclusive"] as const,
            (behavior) =>
              db.transaction(
                db.insert(state.users).values({ name: behavior, email: `${behavior}@x` }),
                { behavior },
              ),
            { concurrency: 1, discard: true },
          );
          expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 3 });
        }));

      test("serializable is accepted, other isolation levels are defects", (db) =>
        Effect.gen(function* () {
          expect(yield* db.transaction(Effect.succeed(1), { isolationLevel: "serializable" })).toBe(
            1,
          );
          const error = yield* defect(
            db.transaction(Effect.void, { isolationLevel: "read committed" }),
          );
          expect(error).toBeInstanceOf(Client.TransactionOptionsError);
          expect(
            yield* defect(db.transaction(Effect.void, { accessMode: "read only" })),
          ).toBeInstanceOf(Client.TransactionOptionsError);
        }));
    });

    test("a value outside the declared ones is a defect, never SQL", (db) =>
      Effect.gen(function* () {
        const error = yield* defect(
          // @ts-expect-error not an isolation level: transaction checks at run time too.
          db.transaction(Effect.void, { isolationLevel: "serializable; DROP TABLE users" }),
        );
        expect(error).toBeInstanceOf(Client.TransactionOptionsError);
      }));

    test("options on a nested transaction are a defect and roll back the outer one", (db, state) =>
      Effect.gen(function* () {
        const error = yield* defect(
          db.transaction(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
              yield* db.transaction(Effect.void, { isolationLevel: "serializable" });
            }),
          ),
        );
        expect(error).toBeInstanceOf(Client.TransactionOptionsError);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("inTransaction lets code pass options only when it opens the transaction", (db, state) =>
      Effect.gen(function* () {
        // What a library store does when it can't know whether its caller
        // already opened a transaction.
        const store = Effect.fn("store")(function* () {
          const options = (yield* db.inTransaction)
            ? Option.none()
            : Option.some<Client.TransactionOptions>({ isolationLevel: "serializable" });
          const insert = Effect.andThen(
            db
              .insert(state.users)
              .values({ name: "Ada", email: Option.isNone(options) ? "inner@x" : "outer@x" }),
            db.inTransaction,
          );
          return yield* Option.match(options, {
            onNone: () => db.transaction(insert),
            onSome: (opts) => db.transaction(insert, opts),
          });
        });
        expect(yield* db.inTransaction).toBe(false);
        expect(yield* store()).toBe(true);
        expect(yield* db.transaction(store())).toBe(true);
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 2 });
      }));

    test("no options, or empty ones, nest as before", (db, state) =>
      Effect.gen(function* () {
        yield* db.transaction(
          db.transaction(db.insert(state.users).values({ name: "Ada", email: "a@x" }), {}),
        );
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 1 });
      }));

    describe.runIf(h.name === "postgres")("on Postgres", () => {
      test("retrying serialization failures, as documented", (db, state) =>
        Effect.gen(function* () {
          // Write skew: two transactions each read the count, then insert.
          // Serializable lets only one commit; the other is retried.
          const bothRead = yield* Deferred.make<void>();
          let reads = 0;
          let attempts = 0;
          const insertIfFew = (name: string) =>
            db
              .transaction(
                Effect.gen(function* () {
                  attempts++;
                  const { n: total } = yield* db.select({ n: count() }).from(state.users).one();
                  if (++reads === 2) yield* Deferred.succeed(bothRead, undefined);
                  yield* Deferred.await(bothRead);
                  if (total < 2) yield* db.insert(state.users).values({ name, email: `${name}@x` });
                }),
                { isolationLevel: "serializable" },
              )
              .pipe(
                Effect.retry({
                  while: (entry) =>
                    Predicate.isTagged(entry, "SqlError") &&
                    (Predicate.isTagged(entry.reason, "SerializationError") ||
                      Predicate.isTagged(entry.reason, "DeadlockError")),
                  times: 5,
                  schedule: Schedule.exponential("10 millis").pipe(Schedule.jittered),
                }),
              );
          yield* Effect.all([insertIfFew("a"), insertIfFew("b")], { concurrency: 2 });
          // At least one retry. A retry that starts before the other
          // transaction commits reads the old count and conflicts again, so
          // under load there can be more.
          expect(attempts).toBeGreaterThanOrEqual(3);
          expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 2 });
        }));
    });
  });

  describe("db.batch", () => {
    test("runs builders in order and returns each result", (db, state) =>
      Effect.gen(function* () {
        const [inserted, , rows, none] = yield* db.batch([
          db
            .insert(state.users)
            .values({ name: "Ada", email: "a@x" })
            .returning({ id: state.users.id }),
          db.insert(state.users).values({ name: "Bob", email: "b@x" }),
          db.select({ name: state.users.name }).from(state.users).orderBy(state.users.name),
          db.select().from(state.posts),
        ]);
        expect(inserted).toEqual([{ id: 1 }]);
        expect(rows).toEqual([{ name: "Ada" }, { name: "Bob" }]);
        expect(none).toEqual([]);
        // The result types follow the queries.
        const name: string = Array.getUnsafe(rows, 0).name;
        expect(name).toBe("Ada");
      }));

    seeded("updates and deletes, with and without returning", (db, state) =>
      Effect.gen(function* () {
        const [updated, , , remaining] = yield* db.batch([
          db.update(state.users).set({ age: 99 }).where(eq(state.users.name, "Bob")).returning({
            age: state.users.age,
          }),
          db.deleteFrom(state.comments).all(),
          db.deleteFrom(state.posts).all(),
          db.select({ n: count() }).from(state.posts),
        ]);
        expect(updated).toEqual([{ age: Option.some(99) }]);
        expect(remaining).toEqual([{ n: 0 }]);
      }),
    );

    test("is atomic: when one statement fails, none take effect", (db, state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.batch([
            db.insert(state.users).values({ name: "Ada", email: "a@x" }),
            db.insert(state.users).values({ name: "Ada again", email: "a@x" }),
          ]),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("joins the surrounding transaction", (db, state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.transaction(
            Effect.gen(function* () {
              yield* db.batch([db.insert(state.users).values({ name: "Ada", email: "a@x" })]);
              const [rows] = yield* db.batch([
                db.select({ name: state.users.name }).from(state.users),
              ]);
              expect(rows).toEqual([{ name: "Ada" }]);
              return yield* Effect.fail("boom");
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("an empty batch returns []", (db) =>
      Effect.gen(function* () {
        expect(yield* db.batch([])).toEqual([]);
      }));

    seeded("effects that are not single statements are a defect", (db, state) =>
      // @ts-expect-error .one() is not batchable
      defect(db.batch([db.select().from(state.users).where(eq(state.users.name, "Ada")).one()])),
    );
  });
};
