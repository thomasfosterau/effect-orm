/**
 * Named versions (`Database.add`) against a real database: what one lists,
 * drops, renames and moves, how a database records the ones it has run, and
 * what happens when two branches each add one or the code goes back.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  Database,
  gte,
  Index,
  lower,
  Snapshot,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import {
  type Env,
  failure,
  failureTagged,
  type Harness,
  rawQuery,
  test as registerTest,
} from "../harness.ts";

export const versions = (h: Harness) => {
  const c = h.columns;
  const m = h.migrator;
  const test = <A, E>(name: string, f: () => Effect.Effect<A, E, Env>) => registerTest(h, name, f);

  const users1 = Table.make("users", {
    id: c.integer().autoIncrement(),
    name: c.text().unique(),
    legacyCode: c.text().nullable().named("legacy_code"),
  });
  const posts = Table.make("posts", {
    id: c.integer().autoIncrement(),
    userId: c
      .integer()
      .named("user_id")
      .references(() => users1.id),
    title: c.text(),
  });
  const v1 = Database.make("app", { users: users1, posts });

  const seed = Effect.fn("seed")(function* () {
    const db = yield* Client.make(v1);
    yield* db.insert(users1).values([{ name: "Ada", legacyCode: "x1" }, { name: "Alan" }]);
    yield* db.insert(posts).values([{ userId: 1, title: "Notes" }]);
  });

  const tags = Table.make("tags", { id: c.integer().primaryKey(), label: c.text() });
  const titles = Index.make("posts_title_idx", posts, [posts.title]);

  const recorded = Effect.fn("recorded")(function* () {
    const rows = yield* rawQuery<{ snapshot: string }>(
      `SELECT snapshot FROM _effect_orm_schema ORDER BY id DESC LIMIT 1`,
    );
    const state = yield* Schema.decodeEffect(Snapshot.SnapshotFromJson)(rows[0]?.snapshot ?? "");

    return state.versions ?? [];
  });

  describe("named versions", () => {
    test("list only what changes, and allow only the losses they declare", () =>
      Effect.gen(function* () {
        const users2 = Table.make("users", {
          id: c.integer().autoIncrement(),
          name: c.text().unique(),
        });
        yield* m.apply(v1);
        yield* seed();

        const undeclared = v1.pipe(Database.add("drop-code", { users: users2 }));
        const error = yield* failure(m.apply(undeclared));
        expect(error).toMatchObject({
          _tag: "DestructiveMigrationError",
          losses: ["drop column users.legacy_code"],
        });

        const v2 = v1.pipe(
          Database.add("drop-code", { users: users2 }, { drops: ["users.legacyCode"] }),
          Database.add("add-tags", { tags }),
        );
        const plan = yield* m.plan(v2);
        expect(plan.losses).toEqual([]);
        expect(plan.accepted).toEqual(["drop column users.legacy_code"]);
        yield* m.apply(v2);
        expect(yield* recorded()).toEqual(["drop-code", "add-tags"]);
        expect(yield* m.plan(v2)).toMatchObject({ statements: [], steps: [], undeclared: [] });

        const db = yield* Client.make(v2);
        expect(yield* db.select().from(users2).orderBy(users2.id)).toEqual([
          { id: 1, name: "Ada" },
          { id: 2, name: "Alan" },
        ]);
        // Carried over, though neither version lists it.
        expect(yield* db.select({ title: posts.title }).from(posts)).toEqual([{ title: "Notes" }]);
      }));

    test("a lossy change is allowed for the column it names", () =>
      Effect.gen(function* () {
        const before = Table.make("ratings", { id: c.integer(), score: c.text() });
        const after = Table.make("ratings", { id: c.integer(), score: c.integer() });
        const base = Database.make("app", { ratings: before });
        yield* m.apply(base);
        yield* (yield* Client.make(base)).insert(before).values({ id: 1, score: "007" });
        const plain = base.pipe(Database.add("scores", { ratings: after }));
        expect((yield* failure(m.apply(plain)))._tag).toBe("DestructiveMigrationError");
        const next = base.pipe(
          Database.add("scores", { ratings: after }, { lossy: ["ratings.score"] }),
        );
        yield* m.apply(next);
        const rows = yield* (yield* Client.make(next)).select().from(after);
        expect(rows).toEqual([{ id: 1, score: 7 }]);
      }));

    test("drop a table with what is on it, and say what else still uses it", () =>
      Effect.gen(function* () {
        const base = Database.make("app", { users: users1, posts, titles });
        yield* m.apply(base);
        const forgot = base.pipe(Database.add("no-posts", {}, { drops: ["posts"] }));
        const error = yield* failure(m.apply(forgot));
        expect(error).toMatchObject({ _tag: "UnsupportedChangeError" });
        expect(error).toHaveProperty("message", expect.stringContaining("index:posts_title_idx"));
        const next = base.pipe(
          Database.add("no-posts", {}, { drops: ["posts", "index:posts_title_idx"] }),
        );
        yield* m.apply(next);
        expect(Record.keys(next.tables)).toEqual(["users"]);
        expect(yield* m.plan(next)).toMatchObject({ statements: [] });
      }));

    test("rename a column: rows, constraints, indexes and views follow", () =>
      Effect.gen(function* () {
        const people1 = Table.make(
          "people",
          { id: c.integer().primaryKey(), name: c.text().unique(), age: c.integer() },
          (t) => [
            Constraint.unique().on(t.name, t.age),
            Constraint.check("people_name_check", gte(t.name, "A")),
          ],
        );
        const people2 = Table.make(
          "people",
          {
            id: c.integer().primaryKey(),
            fullName: c.text().named("full_name").unique(),
            age: c.integer(),
          },
          (t) => [
            Constraint.unique().on(t.fullName, t.age),
            Constraint.check("people_name_check", gte(t.fullName, "A")),
          ],
        );
        const base = Database.make("app", {
          people: people1,
          byName: Index.make("people_lower_idx", people1, [lower(people1.name)]),
          byAge: Index.make("people_age_idx", people1, [people1.age]),
          names: View.make("names", (q) => q.select({ who: people1.name }).from(people1)),
        });
        const names = View.make("names", (q) => q.select({ who: people2.fullName }).from(people2));
        const next = base.pipe(
          Database.add(
            "full-name",
            {
              people: people2,
              byName: Index.make("people_lower_idx", people2, [lower(people2.fullName)]),
              names,
            },
            {
              renames: { "people.name": "fullName" },
              run: (_, to) =>
                to
                  .update(people2)
                  .set({ fullName: sql`${people2.fullName} || '!'`.as(Schema.String) })
                  .all(),
            },
          ),
        );
        yield* m.apply(base);
        yield* (yield* Client.make(base)).insert(people1).values({ id: 1, name: "Ada", age: 36 });
        const plan = yield* m.apply(next);
        expect(plan.losses).toEqual([]);
        expect(plan.statements).toContain(
          `ALTER TABLE "people" RENAME COLUMN "name" TO "full_name"`,
        );
        // The index is renamed with its column, not built again.
        const rebuilt = plan.statements.some((s) => s.includes(`INDEX "people_lower_idx"`));
        expect(rebuilt).toBe(h.dialect.name === "sqlite");
        const db = yield* Client.make(next);
        expect(yield* db.select().from(people2)).toEqual([{ id: 1, fullName: "Ada!", age: 36 }]);
        expect(yield* db.select().from(names)).toEqual([{ who: "Ada!" }]);

        // The database's own names match the declaration's: each constraint can still be dropped.
        const people3 = Table.make("people", {
          id: c.integer().primaryKey(),
          fullName: c.text().named("full_name"),
          age: c.integer(),
        });
        const last = next.pipe(Database.add("no-constraints", { people: people3 }));
        yield* m.apply(last);
        const twice = { fullName: "A", age: 1 };
        yield* (yield* Client.make(last)).insert(people3).values([
          { id: 2, ...twice },
          { id: 3, ...twice },
        ]);
      }));

    test("rename a table: rows, keys and foreign keys to it follow", () =>
      Effect.gen(function* () {
        const accounts = Table.make(
          "accounts",
          { id: c.integer(), name: c.text().unique(), legacyCode: c.text().nullable() },
          (t) => [Constraint.primaryKey({ columns: [t.id] })],
        );
        const old = Table.make(
          "people",
          { id: c.integer(), name: c.text().unique(), legacyCode: c.text().nullable() },
          (t) => [Constraint.primaryKey({ columns: [t.id] })],
        );
        const notes1 = Table.make("notes", {
          id: c.integer().primaryKey(),
          owner: c.integer().references(() => old.id),
        });
        const notes2 = Table.make("notes", {
          id: c.integer().primaryKey(),
          owner: c.integer().references(() => accounts.id),
        });
        const base = Database.make("app", {
          people: old,
          notes: notes1,
          byOwner: Index.make("notes_owner_idx", notes1, [notes1.owner]),
          byCode: Index.make("people_code_idx", old, [old.legacyCode]),
        });
        const next = base.pipe(
          Database.add(
            "accounts",
            {
              accounts,
              notes: notes2,
              byCode: Index.make("people_code_idx", accounts, [accounts.legacyCode]),
            },
            { renames: { people: "accounts" } },
          ),
        );
        yield* m.apply(base);
        const db1 = yield* Client.make(base);
        yield* db1.insert(old).values({ id: 1, name: "Ada" });
        yield* db1.insert(notes1).values({ id: 1, owner: 1 });
        const plan = yield* m.apply(next);
        expect(plan.losses).toEqual([]);
        // Nothing is dropped and added again, but for the constraints SQLite can't rename.
        expect(plan.statements.slice(0, h.dialect.name === "postgres" ? undefined : 1)).toEqual([
          `ALTER TABLE "people" RENAME TO "accounts"`,
          ...(h.dialect.name === "postgres"
            ? [
                `ALTER TABLE "accounts" RENAME CONSTRAINT "people_name_key" TO "accounts_name_key"`,
                `ALTER TABLE "accounts" RENAME CONSTRAINT "people_pkey" TO "accounts_pkey"`,
              ]
            : []),
        ]);
        const db = yield* Client.make(next);
        expect(yield* db.select({ name: accounts.name }).from(accounts)).toEqual([{ name: "Ada" }]);
        const orphan = yield* failure(db.insert(notes2).values({ id: 2, owner: 9 }));
        expect(orphan._tag).toBe("ForeignKeyViolation");
        expect(yield* m.plan(next)).toMatchObject({ statements: [] });
      }));

    test("two branches that each add a version run both, whichever a database had first", () =>
      Effect.gen(function* () {
        const ran: globalThis.Array<string> = [];
        const step = (name: string) => () => Effect.sync(() => void ran.push(name));
        yield* m.apply(v1.pipe(Database.add("index-titles", { titles }, { run: step("titles") })));
        // The other branch merged first, so its version comes first.
        const merged = v1.pipe(
          Database.add("add-tags", { tags }, { run: step("tags") }),
          Database.add("index-titles", { titles }, { run: step("titles") }),
        );
        const plan = yield* m.apply(merged);
        expect(plan.steps.map((s) => s.name)).toEqual([Option.some("add-tags")]);
        expect(ran).toEqual(["titles", "tags"]);
        expect(yield* m.plan(merged)).toMatchObject({ statements: [], steps: [] });
      }));

    test("two versions that change the same table can't run out of order", () =>
      Effect.gen(function* () {
        const withA = Table.make("t", { id: c.integer(), a: c.integer().nullable() });
        const withB = Table.make("t", { id: c.integer(), b: c.integer().nullable() });
        const both = Table.make("t", {
          id: c.integer(),
          a: c.integer().nullable(),
          b: c.integer().nullable(),
        });
        const base = Database.make("app", { t: Table.make("t", { id: c.integer() }) });
        yield* m.apply(base.pipe(Database.add("b", { t: withB })));
        const merged = base.pipe(Database.add("a", { t: withA }), Database.add("b", { t: both }));
        const error = yield* failure(m.apply(merged));
        expect(error._tag).toBe("ChainStateError");
        expect(error).toHaveProperty("message", expect.stringContaining("table:t"));
      }));

    test("an old version of the app is refused, though its schema was never applied", () =>
      Effect.gen(function* () {
        const v2 = v1.pipe(Database.add("add-tags", { tags }));
        const v3 = v2.pipe(Database.add("index-titles", { titles }));
        // v1 to v3 in one go: the database never was at v2 alone.
        yield* m.apply(v1);
        yield* m.apply(v3);
        const neverApplied = Database.make("app", { users: users1, posts, tags });
        const refusals = yield* Effect.forEach(
          [v2, v1, neverApplied],
          (old) => failureTagged(m.apply(old), "DatabaseAheadError"),
          { concurrency: 1 },
        );
        expect(refusals.map((e) => e.versions)).toEqual([
          ["index-titles"],
          ["add-tags", "index-titles"],
          ["add-tags", "index-titles"],
        ]);
        yield* m.apply(v2, { allowRevert: true });
        expect(yield* recorded()).toEqual(["add-tags"]);
        // What went back runs again.
        expect((yield* m.apply(v3)).steps).toHaveLength(1);
      }));

    test("steps recorded by position count for the chain's first versions once named", () =>
      Effect.gen(function* () {
        const ran: globalThis.Array<string> = [];
        const step = (name: string) => () => Effect.sync(() => void ran.push(name));
        const v2 = { ...v1.objects, tags };
        yield* m.apply(Database.add(v1, v2, step("position")));
        const named = v1.pipe(
          Database.add("add-tags", { tags }, { run: step("add-tags") }),
          Database.add("index-titles", { titles }, { run: step("index-titles") }),
        );
        yield* m.apply(named);
        expect(ran).toEqual(["position", "index-titles"]);
        expect(yield* recorded()).toEqual(["add-tags", "index-titles"]);
      }));

    test("a chain that starts unnamed runs once through, then is recorded both ways", () =>
      Effect.gen(function* () {
        const mixed = Database.add(v1, { ...v1.objects, tags }, () => Effect.void).pipe(
          Database.add("index-titles", { titles }),
        );
        expect((yield* m.apply(mixed)).steps).toHaveLength(2);
        expect(yield* m.plan(mixed)).toMatchObject({ statements: [], steps: [] });
      }));

    test("baseline records the names, so no version runs", () =>
      Effect.gen(function* () {
        let runs = 0;
        const app = v1.pipe(
          Database.add("clean", {}, { run: () => Effect.sync(() => void runs++) }),
        );
        yield* m.apply(v1);
        expect((yield* m.baseline(app)).recorded).toBe(true);
        expect((yield* m.baseline(app)).recorded).toBe(false);
        yield* m.apply(app);
        expect(runs).toBe(0);
      }));

    test("a failing version leaves the database, and what it has run, as they were", () =>
      Effect.gen(function* () {
        yield* m.apply(v1);
        const bad = v1.pipe(
          Database.add("add-tags", { tags }),
          Database.add("fails", {}, { run: () => rawQuery(`SELECT * FROM nowhere`) }),
        );
        yield* failure(m.apply(bad));
        expect(yield* recorded()).toEqual([]);
        expect((yield* m.plan(bad)).steps).toHaveLength(2);
      }));
  });
};
