/**
 * Transactions: commit, rollback on failure and on defects, nested
 * transactions as savepoints, reads inside a transaction.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect } from "vite-plus/test";
import { count, eq } from "@effect-orm/core";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const transactions = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("transactions", () => {
    test(
      "commits and returns the effect's value",
      (db, s) =>
        Effect.gen(function* () {
          const id = yield* db.transaction(
            Effect.gen(function* () {
              const [u] = yield* db
                .insert(s.users)
                .values({ name: "Ada", email: "a@x" })
                .returning({ id: s.users.id });
              yield* db.insert(s.posts).values({ authorId: u!.id, title: "t" });
              return u!.id;
            }),
          );
          expect(id).toBe(1);
          expect(yield* db.select({ n: count() }).from(s.posts).one()).toEqual({ n: 1 });
        }),
      ["B3"],
    );

    test("rolls back every statement when the effect fails", (db, s) =>
      Effect.gen(function* () {
        const result = yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
              yield* db.insert(s.users).values({ name: "Bob", email: "b@x" });
              return yield* Effect.fail("boom" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(result).toBe("boom");
        expect(yield* db.select().from(s.users)).toEqual([]);
      }));

    test("rolls back when a statement fails (constraint violation)", (db, s) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.transaction(
            Effect.gen(function* () {
              yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
              yield* db.insert(s.users).values({ name: "Ada again", email: "a@x" });
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(s.users)).toEqual([]);
      }));

    test("rolls back on a defect", (db, s) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          db.transaction(
            Effect.gen(function* () {
              yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
              return yield* Effect.die(new Error("defect"));
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(s.users)).toEqual([]);
      }));

    test(
      "reads inside a transaction see its own writes",
      (db, s) =>
        Effect.gen(function* () {
          const inside = yield* db.transaction(
            Effect.gen(function* () {
              yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
              return yield* db.select({ n: count() }).from(s.users).one();
            }),
          );
          expect(inside).toEqual({ n: 1 });
        }),
      ["B3"],
    );

    test("a nested transaction that fails rolls back only itself (savepoint)", (db, s) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(s.users).values({ name: "Outer", email: "o@x" });
            const inner = yield* db
              .transaction(
                Effect.gen(function* () {
                  yield* db.insert(s.users).values({ name: "Inner", email: "i@x" });
                  return yield* Effect.fail("inner" as const);
                }),
              )
              .pipe(Effect.flip);
            expect(inner).toBe("inner");
            yield* db.insert(s.users).values({ name: "After", email: "a@x" });
          }),
        );
        const names = yield* db.select({ name: s.users.name }).from(s.users).orderBy(s.users.id);
        expect(names.map((r) => r.name)).toEqual(["Outer", "After"]);
      }));

    test(
      "a nested transaction that succeeds commits with its parent",
      (db, s) =>
        Effect.gen(function* () {
          yield* db.transaction(
            Effect.gen(function* () {
              yield* db.insert(s.users).values({ name: "Outer", email: "o@x" });
              yield* db.transaction(db.insert(s.users).values({ name: "Inner", email: "i@x" }));
            }),
          );
          expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 2 });
        }),
      ["B3"],
    );

    test("an outer failure rolls back committed savepoints too", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.transaction(db.insert(s.users).values({ name: "Inner", email: "i@x" }));
              return yield* Effect.fail("outer" as const);
            }),
          )
          .pipe(Effect.ignore);
        expect(yield* db.select().from(s.users)).toEqual([]);
      }));

    test("three levels of nesting", (db, s) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(s.users).values({ name: "L1", email: "1@x" });
            yield* db.transaction(
              Effect.gen(function* () {
                yield* db.insert(s.users).values({ name: "L2", email: "2@x" });
                yield* db
                  .transaction(
                    Effect.gen(function* () {
                      yield* db.insert(s.users).values({ name: "L3", email: "3@x" });
                      return yield* Effect.fail("l3" as const);
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            );
          }),
        );
        const names = yield* db.select({ name: s.users.name }).from(s.users).orderBy(s.users.id);
        expect(names.map((r) => r.name)).toEqual(["L1", "L2"]);
      }));

    seeded("errors caught inside a transaction do not roll it back", (db, s) =>
      Effect.gen(function* () {
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.update(s.users).set({ bio: "changed" }).where(eq(s.users.name, "Bob"));
            yield* db
              .select()
              .from(s.users)
              .where(eq(s.users.id, 999))
              .one()
              .pipe(Effect.catchTag("NotFoundError", () => Effect.void));
          }),
        );
        const bob = yield* db
          .select({ bio: s.users.bio })
          .from(s.users)
          .where(eq(s.users.name, "Bob"))
          .one();
        expect(bob.bio).toBe("changed");
      }),
    );
  });
};
