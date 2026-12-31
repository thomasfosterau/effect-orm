/**
 * Postgres session settings and explicit locks (`Session`), inside a
 * transaction so every statement shares one connection.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Postgres, Role, Session } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test, plain } from "../harness.ts";

export const postgresSession = (h: Harness) => {
  const ledger = Table.make("ledger", { id: Column.integer().primaryKey() });
  const reader = Role.make("session_reader");
  const app = Database.make("pgsession", { ledger, reader });

  const tableLocks = rawQuery<{ mode: string }>(
    `SELECT l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
     WHERE c.relname = 'ledger' AND l.pid = pg_backend_pid() ORDER BY l.mode`,
  );
  const advisoryLocks = Effect.map(
    rawQuery<{ n: number | string }>(
      `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
    ),
    (rows) => Number(rows[0]?.n),
  );

  describe("postgres session and locks", () => {
    test(h, "SET LOCAL, SHOW and RESET", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const seen = yield* db.transaction(
          Effect.gen(function* () {
            expect(plain(yield* Session.show("app.tenant"))).toBe(null);
            yield* Session.set("app.tenant", "acme", { local: true });
            yield* Session.set("statement_timeout", "5s", { local: true });
            const tenant = yield* Session.show("app.tenant");
            const timeout = yield* Session.show("statement_timeout");
            // The same setting, read in a query.
            const [row] = yield* db
              .select({ t: Postgres.currentSetting("app.tenant") })
              .from(Postgres.generateSeries("one", 1, 1));
            yield* Session.reset("statement_timeout");

            return {
              tenant,
              timeout,
              inQuery: row?.t,
              after: yield* Session.show("statement_timeout"),
            };
          }),
        );
        expect(plain(seen)).toEqual({ tenant: "acme", timeout: "5s", inQuery: "acme", after: "0" });
      }),
    );

    test(h, "SET LOCAL ROLE and back", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const roles = yield* db.transaction(
          Effect.gen(function* () {
            yield* Session.setRole(reader, { local: true });
            const as = yield* Session.show("role");
            const [user] = yield* db
              .select({ u: Postgres.currentUser(), s: Postgres.sessionUser() })
              .from(Postgres.generateSeries("one", 1, 1));
            yield* Session.resetRole;

            return { as, user };
          }),
        );
        expect(plain(roles.as)).toBe("session_reader");
        expect(plain(roles.user?.u)).toBe("session_reader");
        expect(plain(roles.user?.s)).not.toBe("session_reader");
      }),
    );

    test(h, "LOCK TABLE holds the mode until the transaction ends", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const modes = yield* db.transaction(
          Effect.gen(function* () {
            yield* Session.lockTable([ledger], "share row exclusive", { nowait: true });

            return (yield* tableLocks).map((tableLock) => tableLock.mode);
          }),
        );
        expect(modes).toContain("ShareRowExclusiveLock");
        expect(yield* tableLocks).toEqual([]);
      }),
    );

    test(h, "advisory locks: transaction and session, exclusive and shared", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        const inside = yield* db.transaction(
          Effect.gen(function* () {
            yield* Session.advisoryXactLock("billing");
            const again = yield* Session.tryAdvisoryXactLock([1, 2]);
            const shared = yield* Session.tryAdvisoryXactLock(42n, { shared: true });
            const held = yield* advisoryLocks;
            // Session locks, released by hand.
            yield* Session.advisoryLock(7);
            const released = yield* Session.advisoryUnlock(7);
            const notHeld = yield* Session.advisoryUnlock(7);
            yield* Session.advisoryLock(8, { shared: true });
            yield* Session.advisoryUnlockAll;

            return { again, shared, held, released, notHeld, left: yield* advisoryLocks };
          }),
        );
        expect(inside).toEqual({
          again: true,
          shared: true,
          held: 3,
          released: true,
          notHeld: false,
          // The transaction's own locks stay until it ends.
          left: 3,
        });
      }),
    );
  });
};
