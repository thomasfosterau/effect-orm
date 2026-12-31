/**
 * Row-level security: policies with typed conditions, enforced for a role,
 * and changed in place by the migrator.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { asc, Database, eq, gt } from "@thomasfosterau/effect-orm";
import { Column, Policy, Postgres, Role, Table } from "@thomasfosterau/effect-orm-pg";
import { failure, type Harness, rawQuery, rootCause, setup, test } from "../harness.ts";

/** Run as `rls_author` with `app.user` set, in a transaction. */
const as = <A, E, R>(user: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* rawQuery(`SET LOCAL ROLE rls_author`);
    yield* rawQuery(`SELECT set_config('app.user', $1, true)`, [user]);
    return yield* effect;
  });

export const postgresPolicies = (h: Harness) => {
  const author = Role.make("rls_author");
  const notes = Table.rowLevelSecurity(
    Table.make("notes", {
      id: Column.integer().primaryKey(),
      owner: Column.text(),
      body: Column.text(),
      stars: Column.integer().default(0),
    }),
  );
  const me = Postgres.currentSetting("app.user");
  const ownNotes = Policy.make("own_notes", notes, {
    to: [author],
    using: (target) => eq(target.owner, me),
    withCheck: (target) => eq(target.owner, me),
  });
  const starred = Policy.make("starred_notes", notes, {
    for: "select",
    to: [author],
    using: (target) => gt(target.stars, 0),
  });
  const app = Database.make("pgpolicies", {
    notes,
    author,
    ownNotes,
    starred,
    grant: Role.grant(author, ["SELECT", "INSERT", "UPDATE", "DELETE"], [notes]),
  });

  describe("postgres row-level security", () => {
    test(h, "policies decide which rows a role sees and writes", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        // Each test runs in a schema of its own: let the role into it.
        yield* rawQuery(
          `DO $$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO rls_author', current_schema()); END $$`,
        );
        yield* db.insert(notes).values([
          { id: 1, owner: "ann", body: "ann's" },
          { id: 2, owner: "bob", body: "bob's" },
          { id: 3, owner: "bob", body: "bob's starred", stars: 2 },
        ]);
        const seen = yield* db.transaction(
          as("ann", db.select({ id: notes.id }).from(notes).orderBy(asc(notes.id))),
        );
        // Her own note, and the starred one (permissive policies combine with OR).
        expect(seen).toEqual([{ id: 1 }, { id: 3 }]);
        // WITH CHECK refuses a row for someone else.
        const err = yield* failure(
          db.transaction(as("ann", db.insert(notes).values({ id: 4, owner: "bob", body: "x" }))),
        );
        // insufficient_privilege: new row violates row-level security policy
        expect(rootCause(err).code).toEqual(Option.some("42501"));
        // Updates only reach visible rows of her own.
        yield* db.transaction(
          as("ann", db.update(notes).set({ body: "edited" }).where(gt(notes.id, 0))),
        );
        const bodies = yield* db
          .select({ id: notes.id, body: notes.body })
          .from(notes)
          .orderBy(asc(notes.id));
        expect(bodies.map((body) => body.body)).toEqual(["edited", "bob's", "bob's starred"]);
      }),
    );

    test(h, "the migrator creates, alters and drops policies", () =>
      Effect.gen(function* () {
        const plan = yield* h.migrator.apply(app);
        expect(plan.statements).toContain(`ALTER TABLE "notes" ENABLE ROW LEVEL SECURITY`);
        expect(plan.statements).toContain(`ALTER TABLE "notes" FORCE ROW LEVEL SECURITY`);
        expect(plan.statements).toContain(
          `CREATE POLICY "own_notes" ON "notes" AS PERMISSIVE FOR ALL TO "rls_author" USING ("notes"."owner" = current_setting('app.user', true)) WITH CHECK ("notes"."owner" = current_setting('app.user', true))`,
        );
        const notes2 = Table.rowLevelSecurity(
          Table.make("notes", {
            id: Column.integer().primaryKey(),
            owner: Column.text(),
            body: Column.text(),
            stars: Column.integer().default(0),
          }),
          { force: false },
        );
        const v2 = Database.make("pgpolicies", {
          notes: notes2,
          author,
          // New condition: altered in place.
          ownNotes: Policy.make("own_notes", notes2, {
            to: [author],
            using: (target) => eq(target.owner, me),
            withCheck: (target) => eq(target.owner, Postgres.currentUser()),
          }),
          // Now restrictive: recreated.
          starred: Policy.make("starred_notes", notes2, {
            as: "restrictive",
            for: "select",
            to: [author],
            using: (target) => gt(target.stars, 0),
          }),
          grant: Role.grant(author, ["SELECT", "INSERT", "UPDATE", "DELETE"], [notes2]),
        });
        const plan2 = yield* h.migrator.apply(v2);
        expect(plan2.statements).toEqual([
          `DROP POLICY IF EXISTS "starred_notes" ON "notes"`,
          `ALTER TABLE "notes" NO FORCE ROW LEVEL SECURITY`,
          `ALTER POLICY "own_notes" ON "notes" WITH CHECK ("notes"."owner" = current_user)`,
          `CREATE POLICY "starred_notes" ON "notes" AS RESTRICTIVE FOR SELECT TO "rls_author" USING ("notes"."stars" > 0)`,
        ]);
        expect((yield* h.migrator.apply(v2)).statements).toEqual([]);
        // Without row-level security or policies.
        const plain = Table.make("notes", {
          id: Column.integer().primaryKey(),
          owner: Column.text(),
          body: Column.text(),
          stars: Column.integer().default(0),
        });
        const plan3 = yield* h.migrator.apply(Database.make("pgpolicies", { notes: plain }), {
          allowDestructive: true,
        });
        expect(plan3.statements).toEqual(
          expect.arrayContaining([
            `DROP POLICY IF EXISTS "own_notes" ON "notes"`,
            `ALTER TABLE "notes" DISABLE ROW LEVEL SECURITY`,
          ]),
        );
      }),
    );
  });
};
