/**
 * Row locks: `.for(strength, options)` on selects. Postgres only; on SQLite
 * a locking read is a defect. Contention is checked on a real server, where
 * two transactions can hold connections at once.
 */
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect } from "vite-plus/test";
import { Dialect, eq, gt } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { failure, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const locking = (h: Harness) => {
  const { seeded, test } = fixture(h);

  describe("row locks", () => {
    test("each strength and option renders its clause", (db, s) =>
      Effect.sync(() => {
        const q = db
          .select({ id: s.posts.id })
          .from(Pg.Table.of(s.posts))
          .where(gt(s.posts.id, 1))
          .limit(2);
        const tail = (sql: string) => sql.slice(sql.indexOf(" LIMIT"));
        const pg = Dialect.postgres;
        expect(tail(q.for("update").toSQL(pg).sql)).toBe(" LIMIT $2 FOR UPDATE");
        expect(tail(q.for("no key update", { noWait: true }).toSQL(pg).sql)).toBe(
          " LIMIT $2 FOR NO KEY UPDATE NOWAIT",
        );
        expect(tail(q.for("share", { skipLocked: true }).toSQL(pg).sql)).toBe(
          " LIMIT $2 FOR SHARE SKIP LOCKED",
        );
        const joined = db
          .select()
          .from(Pg.Table.of(s.posts))
          .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
          .for("key share", { of: Pg.Table.of(s.posts) });
        expect(joined.toSQL(pg).sql).toMatch(/ FOR KEY SHARE OF "posts"$/);
        expect(() => q.for("update", { noWait: true, skipLocked: true })).toThrow(/not both/);
        expect(() => q.for("update").toSQL(Dialect.sqlite)).toThrow(/not supported on sqlite/);
      }));

    seeded("a locking read runs in a transaction", (db, s) =>
      Effect.gen(function* () {
        const read = db.transaction(
          db
            .select({ title: s.posts.title })
            .from(Pg.Table.of(s.posts))
            .where(eq(s.posts.id, 1))
            .for("update"),
        );
        // SQLite has no row locks, so the query dies before it runs.
        const outcome = Exit.match(yield* Effect.exit(read), {
          onSuccess: (rows): ReadonlyArray<unknown> | string => rows,
          onFailure: (cause) => (Cause.hasDies(cause) ? "died" : "failed"),
        });
        expect(outcome).toEqual(h.dialect.name === "sqlite" ? "died" : [{ title: "Effect" }]);
      }),
    );

    describe.runIf(h.name === "postgres")("on Postgres", () => {
      seeded("skipLocked skips rows another transaction holds; noWait fails on them", (db, s) =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            db.transaction(
              Effect.gen(function* () {
                yield* db
                  .select()
                  .from(Pg.Table.of(s.posts))
                  .where(eq(s.posts.id, 1))
                  .for("update");
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(held);

          const free = yield* db.transaction(
            db
              .select({ id: s.posts.id })
              .from(Pg.Table.of(s.posts))
              .orderBy(s.posts.id)
              .for("update", { skipLocked: true }),
          );
          expect(free.map((r) => r.id)).toEqual([2, 3, 4, 5]);

          const error = yield* failure(
            db.transaction(
              db
                .select()
                .from(Pg.Table.of(s.posts))
                .where(eq(s.posts.id, 1))
                .for("update", { noWait: true }),
            ),
          );
          expect(error._tag).toBe("SqlError");

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
        }),
      );
    });
  });
};
