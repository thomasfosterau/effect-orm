import * as Option from "effect/Option";
/**
 * Transactions: commit, rollback on failure and on defects, nested
 * transactions as savepoints, reads inside a transaction.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { assert, describe, expect } from "vite-plus/test";
import { count, eq } from "@thomasfosterau/effect-orm";
import { ExpectationError, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const transactions = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("transactions", () => {
    test("commits and returns the effect's value", (db, state) =>
      Effect.gen(function* () {
        const id = yield* db.transaction(
          Effect.gen(function* () {
            const [input] = yield* db
              .insert(state.users)
              .values({ name: "Ada", email: "a@x" })
              .returning({ id: state.users.id });
            assert.isDefined(input);
            yield* db.insert(state.posts).values({ authorId: input.id, title: "t" });

            return input.id;
          }),
        );
        expect(id).toBe(1);
        expect(yield* db.select({ n: count() }).from(state.posts).one()).toEqual({ n: 1 });
      }));

    test("rolls back every statement when the effect fails", (db, state) =>
      Effect.gen(function* () {
        const result = yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
              yield* db.insert(state.users).values({ name: "Bob", email: "b@x" });
              return yield* Effect.fail("boom" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(result).toBe("boom");
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("rolls back when a statement fails (constraint violation)", (db, state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.transaction(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
              yield* db.insert(state.users).values({ name: "Ada again", email: "a@x" });
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("rolls back on a defect", (db, state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.transaction(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
              return yield* Effect.die(new ExpectationError({ message: "defect" }));
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("reads inside a transaction see its own writes", (db, state) =>
      Effect.gen(function* () {
        const inside = yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
            return yield* db.select({ n: count() }).from(state.users).one();
          }),
        );
        expect(inside).toEqual({ n: 1 });
      }));

    test("a nested transaction that fails rolls back only itself (savepoint)", (db, state) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.users).values({ name: "Outer", email: "o@x" });
            const inner = yield* db
              .transaction(
                Effect.gen(function* () {
                  yield* db.insert(state.users).values({ name: "Inner", email: "i@x" });
                  return yield* Effect.fail("inner" as const);
                }),
              )
              .pipe(Effect.flip);
            expect(inner).toBe("inner");
            yield* db.insert(state.users).values({ name: "After", email: "a@x" });
          }),
        );
        const names = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(state.users.id);
        expect(names.map((name) => name.name)).toEqual(["Outer", "After"]);
      }));

    test("a nested transaction that succeeds commits with its parent", (db, state) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.users).values({ name: "Outer", email: "o@x" });
            yield* db.transaction(db.insert(state.users).values({ name: "Inner", email: "i@x" }));
          }),
        );
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 2 });
      }));

    test("an outer failure rolls back committed savepoints too", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.transaction(db.insert(state.users).values({ name: "Inner", email: "i@x" }));
              return yield* Effect.fail("outer" as const);
            }),
          )
          .pipe(Effect.ignore);
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("three levels of nesting", (db, state) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.users).values({ name: "L1", email: "1@x" });
            yield* db.transaction(
              Effect.gen(function* () {
                yield* db.insert(state.users).values({ name: "L2", email: "2@x" });
                yield* db
                  .transaction(
                    Effect.gen(function* () {
                      yield* db.insert(state.users).values({ name: "L3", email: "3@x" });
                      return yield* Effect.fail("l3" as const);
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            );
          }),
        );
        const names = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(state.users.id);
        expect(names.map((name) => name.name)).toEqual(["L1", "L2"]);
      }));

    seeded("errors caught inside a transaction do not roll it back", (db, state) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db
              .update(state.users)
              .set({ bio: "changed" })
              .where(eq(state.users.name, "Bob"));
            yield* db
              .select()
              .from(state.users)
              .where(eq(state.users.id, 999))
              .one()
              .pipe(Effect.catchNoSuchElement);
          }),
        );
        const bob = yield* db
          .select({ bio: state.users.bio })
          .from(state.users)
          .where(eq(state.users.name, "Bob"))
          .one();
        expect(bob.bio).toEqual(Option.some("changed"));
      }),
    );
  });
};
