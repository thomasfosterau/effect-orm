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
  const columns = h.columns;
  const migrator = h.migrator;
  const test = <A, E>(name: string, transform: () => Effect.Effect<A, E, Env>) =>
    registerTest(h, name, transform);

  const users1 = Table.make("users", {
    id: columns.integer().autoIncrement(),
    name: columns.text().unique(),
    legacyCode: columns.text().nullable().named("legacy_code"),
  });
  const posts = Table.make("posts", {
    id: columns.integer().autoIncrement(),
    userId: columns
      .integer()
      .named("user_id")
      .references(() => users1.id),
    title: columns.text(),
  });
  const v1 = Database.make("app", { users: users1, posts });

  const seed = Effect.fn("seed")(function* () {
    const db = yield* Client.make(v1);
    yield* db.insert(users1).values([{ name: "Ada", legacyCode: "x1" }, { name: "Alan" }]);
    yield* db.insert(posts).values([{ userId: 1, title: "Notes" }]);
  });

  const tags = Table.make("tags", { id: columns.integer().primaryKey(), label: columns.text() });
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
          id: columns.integer().autoIncrement(),
          name: columns.text().unique(),
        });
        yield* migrator.apply(v1);
        yield* seed();

        const undeclared = v1.pipe(Database.add("drop-code", { users: users2 }));
        const error = yield* failure(migrator.apply(undeclared));
        expect(error).toMatchObject({
          _tag: "DestructiveMigrationError",
          losses: ["drop column users.legacy_code"],
        });

        const v2 = v1.pipe(
          Database.add("drop-code", { users: users2 }, { drops: ["users.legacyCode"] }),
          Database.add("add-tags", { tags }),
        );
        const plan = yield* migrator.plan(v2);
        expect(plan.losses).toEqual([]);
        expect(plan.accepted).toEqual(["drop column users.legacy_code"]);
        yield* migrator.apply(v2);
        expect(yield* recorded()).toEqual(["drop-code", "add-tags"]);
        expect(yield* migrator.plan(v2)).toMatchObject({
          statements: [],
          steps: [],
          undeclared: [],
        });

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
        const before = Table.make("ratings", { id: columns.integer(), score: columns.text() });
        const after = Table.make("ratings", { id: columns.integer(), score: columns.integer() });
        const base = Database.make("app", { ratings: before });
        yield* migrator.apply(base);
        yield* (yield* Client.make(base)).insert(before).values({ id: 1, score: "007" });
        const plain = base.pipe(Database.add("scores", { ratings: after }));
        expect((yield* failure(migrator.apply(plain)))._tag).toBe("DestructiveMigrationError");
        const next = base.pipe(
          Database.add("scores", { ratings: after }, { lossy: ["ratings.score"] }),
        );
        yield* migrator.apply(next);
        const rows = yield* (yield* Client.make(next)).select().from(after);
        expect(rows).toEqual([{ id: 1, score: 7 }]);
      }));

    test("drop a table with what is on it, and say what else still uses it", () =>
      Effect.gen(function* () {
        const base = Database.make("app", { users: users1, posts, titles });
        yield* migrator.apply(base);
        const forgot = base.pipe(Database.add("no-posts", {}, { drops: ["posts"] }));
        const error = yield* failure(migrator.apply(forgot));
        expect(error).toMatchObject({ _tag: "UnsupportedChangeError" });
        expect(error).toHaveProperty("message", expect.stringContaining("index:posts_title_idx"));
        const next = base.pipe(
          Database.add("no-posts", {}, { drops: ["posts", "index:posts_title_idx"] }),
        );
        yield* migrator.apply(next);
        expect(Record.keys(next.tables)).toEqual(["users"]);
        expect(yield* migrator.plan(next)).toMatchObject({ statements: [] });
      }));

    test("rename a column: rows, constraints, indexes and views follow", () =>
      Effect.gen(function* () {
        const people1 = Table.make(
          "people",
          {
            id: columns.integer().primaryKey(),
            name: columns.text().unique(),
            age: columns.integer(),
          },
          (table) => [
            Constraint.unique().on(table.name, table.age),
            Constraint.check("people_name_check", gte(table.name, "A")),
          ],
        );
        const people2 = Table.make(
          "people",
          {
            id: columns.integer().primaryKey(),
            fullName: columns.text().named("full_name").unique(),
            age: columns.integer(),
          },
          (table) => [
            Constraint.unique().on(table.fullName, table.age),
            Constraint.check("people_name_check", gte(table.fullName, "A")),
          ],
        );
        const base = Database.make("app", {
          people: people1,
          byName: Index.make("people_lower_idx", people1, [lower(people1.name)]),
          byAge: Index.make("people_age_idx", people1, [people1.age]),
          names: View.make("names", (queryBuilders) =>
            queryBuilders.select({ who: people1.name }).from(people1),
          ),
        });
        const names = View.make("names", (queryBuilders) =>
          queryBuilders.select({ who: people2.fullName }).from(people2),
        );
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
        yield* migrator.apply(base);
        yield* (yield* Client.make(base)).insert(people1).values({ id: 1, name: "Ada", age: 36 });
        const plan = yield* migrator.apply(next);
        expect(plan.losses).toEqual([]);
        expect(plan.statements).toContain(
          `ALTER TABLE "people" RENAME COLUMN "name" TO "full_name"`,
        );
        // The index is renamed with its column, not built again.
        const rebuilt = plan.statements.some((statement) =>
          statement.includes(`INDEX "people_lower_idx"`),
        );
        expect(rebuilt).toBe(h.dialect.name === "sqlite");
        const db = yield* Client.make(next);
        expect(yield* db.select().from(people2)).toEqual([{ id: 1, fullName: "Ada!", age: 36 }]);
        expect(yield* db.select().from(names)).toEqual([{ who: "Ada!" }]);

        // The database's own names match the declaration's: each constraint can still be dropped.
        const people3 = Table.make("people", {
          id: columns.integer().primaryKey(),
          fullName: columns.text().named("full_name"),
          age: columns.integer(),
        });
        const last = next.pipe(Database.add("no-constraints", { people: people3 }));
        yield* migrator.apply(last);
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
          {
            id: columns.integer(),
            name: columns.text().unique(),
            legacyCode: columns.text().nullable(),
          },
          (table) => [Constraint.primaryKey({ columns: [table.id] })],
        );
        const old = Table.make(
          "people",
          {
            id: columns.integer(),
            name: columns.text().unique(),
            legacyCode: columns.text().nullable(),
          },
          (table) => [Constraint.primaryKey({ columns: [table.id] })],
        );
        const notes1 = Table.make("notes", {
          id: columns.integer().primaryKey(),
          owner: columns.integer().references(() => old.id),
        });
        const notes2 = Table.make("notes", {
          id: columns.integer().primaryKey(),
          owner: columns.integer().references(() => accounts.id),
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
        yield* migrator.apply(base);
        const db1 = yield* Client.make(base);
        yield* db1.insert(old).values({ id: 1, name: "Ada" });
        yield* db1.insert(notes1).values({ id: 1, owner: 1 });
        const plan = yield* migrator.apply(next);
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
        expect(yield* migrator.plan(next)).toMatchObject({ statements: [] });
      }));

    test("two branches that each add a version run both, whichever a database had first", () =>
      Effect.gen(function* () {
        const ran: globalThis.Array<string> = [];
        const step = (name: string) => () => Effect.sync(() => void ran.push(name));
        yield* migrator.apply(
          v1.pipe(Database.add("index-titles", { titles }, { run: step("titles") })),
        );
        // The other branch merged first, so its version comes first.
        const merged = v1.pipe(
          Database.add("add-tags", { tags }, { run: step("tags") }),
          Database.add("index-titles", { titles }, { run: step("titles") }),
        );
        const plan = yield* migrator.apply(merged);
        expect(plan.steps.map((planStep) => planStep.name)).toEqual([Option.some("add-tags")]);
        expect(ran).toEqual(["titles", "tags"]);
        expect(yield* migrator.plan(merged)).toMatchObject({ statements: [], steps: [] });
      }));

    test("two versions that change the same table can't run out of order", () =>
      Effect.gen(function* () {
        const withA = Table.make("t", { id: columns.integer(), a: columns.integer().nullable() });
        const withB = Table.make("t", { id: columns.integer(), b: columns.integer().nullable() });
        const both = Table.make("t", {
          id: columns.integer(),
          a: columns.integer().nullable(),
          b: columns.integer().nullable(),
        });
        const base = Database.make("app", { t: Table.make("t", { id: columns.integer() }) });
        yield* migrator.apply(base.pipe(Database.add("b", { t: withB })));
        const merged = base.pipe(Database.add("a", { t: withA }), Database.add("b", { t: both }));
        const error = yield* failure(migrator.apply(merged));
        expect(error._tag).toBe("ChainStateError");
        expect(error).toHaveProperty("message", expect.stringContaining("table:t"));
      }));

    test("an old version of the app is refused, though its schema was never applied", () =>
      Effect.gen(function* () {
        const v2 = v1.pipe(Database.add("add-tags", { tags }));
        const v3 = v2.pipe(Database.add("index-titles", { titles }));
        // v1 to v3 in one go: the database never was at v2 alone.
        yield* migrator.apply(v1);
        yield* migrator.apply(v3);
        const neverApplied = Database.make("app", { users: users1, posts, tags });
        const refusals = yield* Effect.forEach(
          [v2, v1, neverApplied],
          (old) => failureTagged(migrator.apply(old), "DatabaseAheadError"),
          { concurrency: 1 },
        );
        expect(refusals.map((refusal) => refusal.versions)).toEqual([
          ["index-titles"],
          ["add-tags", "index-titles"],
          ["add-tags", "index-titles"],
        ]);
        yield* migrator.apply(v2, { allowRevert: true });
        expect(yield* recorded()).toEqual(["add-tags"]);
        // What went back runs again.
        expect((yield* migrator.apply(v3)).steps).toHaveLength(1);
      }));

    test("steps recorded by position count for the chain's first versions once named", () =>
      Effect.gen(function* () {
        const ran: globalThis.Array<string> = [];
        const step = (name: string) => () => Effect.sync(() => void ran.push(name));
        const v2 = { ...v1.objects, tags };
        yield* migrator.apply(Database.add(v1, v2, step("position")));
        const named = v1.pipe(
          Database.add("add-tags", { tags }, { run: step("add-tags") }),
          Database.add("index-titles", { titles }, { run: step("index-titles") }),
        );
        yield* migrator.apply(named);
        expect(ran).toEqual(["position", "index-titles"]);
        expect(yield* recorded()).toEqual(["add-tags", "index-titles"]);
      }));

    test("a chain that starts unnamed runs once through, then is recorded both ways", () =>
      Effect.gen(function* () {
        const mixed = Database.add(v1, { ...v1.objects, tags }, () => Effect.void).pipe(
          Database.add("index-titles", { titles }),
        );
        expect((yield* migrator.apply(mixed)).steps).toHaveLength(2);
        expect(yield* migrator.plan(mixed)).toMatchObject({ statements: [], steps: [] });
      }));

    test("baseline records the names, so no version runs", () =>
      Effect.gen(function* () {
        let runs = 0;
        const app = v1.pipe(
          Database.add("clean", {}, { run: () => Effect.sync(() => void runs++) }),
        );
        yield* migrator.apply(v1);
        expect((yield* migrator.baseline(app)).recorded).toBe(true);
        expect((yield* migrator.baseline(app)).recorded).toBe(false);
        yield* migrator.apply(app);
        expect(runs).toBe(0);
      }));

    test("a failing version leaves the database, and what it has run, as they were", () =>
      Effect.gen(function* () {
        yield* migrator.apply(v1);
        const bad = v1.pipe(
          Database.add("add-tags", { tags }),
          Database.add("fails", {}, { run: () => rawQuery(`SELECT * FROM nowhere`) }),
        );
        yield* failure(migrator.apply(bad));
        expect(yield* recorded()).toEqual([]);
        expect((yield* migrator.plan(bad)).steps).toHaveLength(2);
      }));
  });
};
