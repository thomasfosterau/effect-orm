/**
 * Dialect-specific conflict handling on writes: SQLite's `INSERT OR ...` /
 * `UPDATE OR ...`, and Postgres's `ON CONFLICT ON CONSTRAINT name`.
 */
import * as Effect from "effect/Effect";
import { assert, describe, expect } from "vite-plus/test";
import { asc, count, eq, excluded } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const conflicts = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("conflict handling", () => {
    describe.runIf(h.dialect.name === "sqlite")("on SQLite", () => {
      seeded("INSERT OR IGNORE skips the rows that break a constraint (SQLite)", (db, state) =>
        Effect.gen(function* () {
          const users = Sqlite.Table.of(state.users);
          const insert = db
            .insert(users)
            .values([
              { name: "Ada again", email: "ada@example.com" },
              { name: "Eve", email: "eve@example.com" },
            ])
            .or("ignore");
          expect(insert.toSQL().sql.startsWith(`INSERT OR IGNORE INTO "users"`)).toBe(true);
          yield* insert;
          const rows = yield* db.select({ name: users.name }).from(users).orderBy(asc(users.id));
          expect(rows.map((row) => row.name)).toEqual(["Ada", "Bob", "Cy", "Dee", "Eve"]);
        }),
      );

      seeded("INSERT OR REPLACE replaces the row it conflicts with (SQLite)", (db, state) =>
        Effect.gen(function* () {
          const users = Sqlite.Table.of(state.users);
          const [row] = yield* db
            .insert(users)
            .values({ name: "Dee Two", email: "dee@example.com" })
            .or("replace")
            .returning({ id: users.id, name: users.name });
          assert.isDefined(row);
          // The old row is deleted first (Dee has no posts that reference
          // her), so the new one gets a new id.
          expect(row.name).toBe("Dee Two");
          expect(row.id).toBe(5);
          const oneResult = yield* db.select({ n: count() }).from(users).one();
          expect(oneResult.n).toBe(4);
        }),
      );

      seeded(
        "UPDATE OR IGNORE skips the rows that would break a constraint (SQLite)",
        (db, state) =>
          Effect.gen(function* () {
            const users = Sqlite.Table.of(state.users);
            const update = db
              .update(users)
              .set({ email: "bob@example.com" })
              .where(eq(users.name, "Ada"))
              .or("ignore");
            expect(update.toSQL().sql.startsWith(`UPDATE OR IGNORE "users" SET`)).toBe(true);
            yield* update;
            const ada = yield* db
              .select({ email: users.email })
              .from(users)
              .where(eq(users.name, "Ada"))
              .one();
            expect(ada.email).toBe("ada@example.com");
            // Without it, the update fails.
            const failed = yield* db
              .update(users)
              .set({ email: "bob@example.com" })
              .where(eq(users.name, "Ada"))
              .pipe(Effect.flip);
            expect(failed._tag).toBe("UniqueViolation");
          }),
      );
    });

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      seeded("ON CONFLICT ON CONSTRAINT names the constraint (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const users = Pg.Table.of(state.users);
          const upsert = db
            .insert(users)
            .values({ name: "Ada Lovelace", email: "ada@example.com" })
            .onConflictDoUpdate({
              target: { constraint: "users_email_key" },
              set: { name: excluded(users.name) },
            });
          expect(upsert.toSQL().sql).toContain(
            `ON CONFLICT ON CONSTRAINT "users_email_key" DO UPDATE SET`,
          );
          yield* upsert;
          yield* db
            .insert(users)
            .values({ name: "Bob again", email: "bob@example.com" })
            .onConflictDoNothing({ target: { constraint: "users_email_key" } });
          const rows = yield* db.select({ name: users.name }).from(users).orderBy(asc(users.id));
          expect(rows.map((row) => row.name)).toEqual(["Ada Lovelace", "Bob", "Cy", "Dee"]);
        }),
      );
    });
  });
};
