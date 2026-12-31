/**
 * SQLite-only behaviour: storage formats, triggers, table rebuilds that
 * keep foreign keys honest, and case-insensitive LIKE.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { assert, describe, expect } from "vite-plus/test";
import {
  asc,
  Client,
  collate,
  Database,
  eq,
  like,
  min,
  ne,
  Query,
  Table,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator, Trigger } from "@thomasfosterau/effect-orm-sqlite";
import type { BugId } from "../bugs.ts";
import {
  type Env,
  failure,
  type Harness,
  rawQuery,
  rootCause,
  test as registerTest,
} from "../harness.ts";

export const sqliteOnly = (h: Harness) => {
  const users = Table.make("users", {
    id: Column.integer().autoIncrement(),
    name: Column.text(),
    active: Column.boolean().default(true),
    seenAt: Column.timestamp().named("seen_at").nullable(),
    edits: Column.integer().default(0),
  });
  const posts = Table.make("posts", {
    id: Column.integer().autoIncrement(),
    authorId: Column.integer()
      .named("author_id")
      .references(() => users.id),
    title: Column.text(),
  });
  const countEdits = Trigger.make("users_count_edits", {
    table: users,
    timing: "AFTER",
    event: { update: [users.name] },
    body: `UPDATE users SET edits = edits + 1 WHERE id = NEW.id`,
  });
  const scores = Table.make("scores", {
    id: Column.integer().autoIncrement(),
    points: Column.bigint().default(0n),
    badge: Column.blob().nullable(),
    nick: Column.text().collate("NOCASE").nullable(),
  });
  const renames = Table.make("renames", {
    id: Column.integer().autoIncrement(),
    userId: Column.integer().named("user_id"),
    before: Column.text(),
    after: Column.text(),
  });
  const unbound = Query.unbound;
  // Typed: NEW and OLD from the table, statements from the query builder.
  const logRenames = Trigger.make(
    "users_log_renames",
    {
      table: users,
      timing: "AFTER",
      event: "UPDATE",
      when: ({ NEW, OLD }) => ne(NEW.name, OLD.name),
    },
    ({ NEW, OLD }) => [
      unbound.insert(renames).values({ userId: NEW.id, before: OLD.name, after: NEW.name }),
    ],
  );
  const noRoot = Trigger.make(
    "users_no_root",
    { table: users, timing: "BEFORE", event: "INSERT" },
    ({ NEW }) => [Trigger.raise("abort", "root is reserved", { when: eq(NEW.name, "root") })],
  );
  const app = Database.make("app", { users, posts, countEdits });
  const typed = Database.make("app", { users, posts, countEdits, renames, logRenames, noRoot });
  const scoring = Database.make("scoring", { scores });

  const test = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
    bugs?: ReadonlyArray<BugId>,
  ) =>
    registerTest(
      h,
      name,
      () =>
        Effect.gen(function* () {
          yield* Migrator.apply(app);
          return yield* transform(yield* Client.make(app));
        }),
      bugs,
    );
  const scoresTest = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof scoring>) => Effect.Effect<A, E, Env>,
  ) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        yield* Migrator.apply(scoring);
        return yield* transform(yield* Client.make(scoring));
      }),
    );

  describe("sqlite storage and objects", () => {
    scoresTest("blob columns store bytes as Uint8Array", (db) =>
      Effect.gen(function* () {
        yield* db.insert(scores).values({ badge: new Uint8Array([0, 1, 254, 255]) });
        const row = yield* db.select({ badge: scores.badge }).from(scores).one();
        expect(row.badge).toEqual(Option.some(new Uint8Array([0, 1, 254, 255])));
        expect((yield* Effect.fromOption(row.badge)).constructor).toBe(Uint8Array);
      }),
    );

    scoresTest("collations: NOCASE columns and COLLATE in expressions", (db) =>
      Effect.gen(function* () {
        yield* db.insert(scores).values([{ nick: "ada" }, { nick: "Bob" }, { nick: "ADA2" }]);
        // The column compares without case.
        const found = yield* db
          .select({ nick: scores.nick })
          .from(scores)
          .where(eq(scores.nick, "ADA"));
        expect(found).toEqual([{ nick: Option.some("ada") }]);
        // BINARY sorts uppercase first; the column's NOCASE does not.
        const binary = yield* db
          .select({ nick: scores.nick })
          .from(scores)
          .orderBy(asc(collate(scores.nick, "BINARY")));
        expect(binary.map((result) => Option.getOrNull(result.nick))).toEqual([
          "ADA2",
          "Bob",
          "ada",
        ]);
        const nocase = yield* db
          .select({ nick: scores.nick })
          .from(scores)
          .orderBy(asc(scores.nick));
        expect(nocase.map((result) => Option.getOrNull(result.nick))).toEqual([
          "ada",
          "ADA2",
          "Bob",
        ]);
      }),
    );

    test("booleans are stored as 0/1 and timestamps as epoch milliseconds", (db) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2024-01-02T03:04:05.006Z");
        yield* db.insert(users).values({ name: "Ada", active: false, seenAt: at });
        const [raw] = yield* rawQuery<{ active: number | bigint; seen_at: number | bigint }>(
          `SELECT active, seen_at FROM users`,
        );
        assert.isDefined(raw);
        // As bigints when the harness turns SqlClient.SafeIntegers on.
        expect({ active: Number(raw.active), seen_at: Number(raw.seen_at) }).toEqual({
          active: 0,
          seen_at: DateTime.toEpochMillis(at),
        });
      }));

    scoresTest("bigint columns decode to bigint, filter, and default", (db) =>
      Effect.gen(function* () {
        yield* db.insert(scores).values([{ points: 3_000_000_000n }, { points: -1n }, {}]);
        const rows = yield* db.select({ points: scores.points }).from(scores).orderBy(scores.id);
        expect(rows).toEqual([{ points: 3_000_000_000n }, { points: -1n }, { points: 0n }]);
        const hit = yield* db
          .select({ id: scores.id })
          .from(scores)
          .where(eq(scores.points, 3_000_000_000n));
        expect(hit).toEqual([{ id: 1 }]);
        const [lowest] = yield* db.select({ m: min(scores.points) }).from(scores);
        expect(lowest).toEqual({ m: Option.some(-1n) });
      }),
    );

    describe.runIf(h.safeIntegers)("under SafeIntegers", () => {
      scoresTest("bigint columns are exact past 2^53 under SafeIntegers", (db) =>
        Effect.gen(function* () {
          const big = 9_007_199_254_740_993n; // 2^53 + 1
          yield* db.insert(scores).values([{ points: big }, { points: -big }]);
          const rows = yield* db
            .select({ points: scores.points })
            .from(scores)
            .where(eq(scores.points, big));
          expect(rows).toEqual([{ points: big }]);
        }),
      );
    });

    test("foreign keys are enforced", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(posts).values({ authorId: 42, title: "orphan" }));
        expect(err._tag).toBe("ForeignKeyViolation");
      }));

    test("triggers fire on the declared columns only", (db) =>
      Effect.gen(function* () {
        yield* db.insert(users).values({ name: "Ada" });
        yield* db.update(users).set({ name: "Ada L." }).where(eq(users.id, 1));
        yield* db.update(users).set({ active: false }).where(eq(users.id, 1));
        const row = yield* db.select({ edits: users.edits }).from(users).one();
        expect(row.edits).toBe(1);
      }));

    registerTest(h, "typed triggers: NEW / OLD, a typed WHEN, queries and RAISE", () =>
      Effect.gen(function* () {
        yield* Migrator.apply(typed);
        const db = yield* Client.make(typed);
        yield* db.insert(users).values({ name: "Ada" });
        yield* db.update(users).set({ name: "Ada" }).where(eq(users.id, 1));
        yield* db.update(users).set({ name: "Ada L." }).where(eq(users.id, 1));
        expect(
          yield* db.select({ before: renames.before, after: renames.after }).from(renames),
        ).toEqual([{ before: "Ada", after: "Ada L." }]);
        const err = yield* failure(db.insert(users).values({ name: "root" }));
        expect(rootCause(err).message).toContain("root is reserved");
      }),
    );

    test("LIKE is case-insensitive for ASCII on SQLite", (db) =>
      Effect.gen(function* () {
        yield* db.insert(users).values({ name: "Ada" });
        expect(yield* db.select().from(users).where(like(users.name, "ada"))).toHaveLength(1);
      }));

    test("a table rebuild keeps rows, foreign keys and triggers", () =>
      Effect.gen(function* () {
        yield* rawQuery(`INSERT INTO users (name) VALUES ('Ada'), ('Bob')`);
        yield* rawQuery(`INSERT INTO posts (author_id, title) VALUES (2, 'Hi')`);
        // Changing a column's type rebuilds the table.
        const users2 = Table.make("users", {
          id: Column.integer().autoIncrement(),
          name: Column.text(),
          active: Column.boolean().default(true),
          seenAt: Column.text().named("seen_at").nullable(),
          edits: Column.integer().default(0),
        });
        const countEdits2 = Trigger.make("users_count_edits", {
          table: users2,
          timing: "AFTER",
          event: { update: [users2.name] },
          body: `UPDATE users SET edits = edits + 1 WHERE id = NEW.id`,
        });
        const plan = yield* Migrator.apply(
          Database.make("app", { users: users2, posts, countEdits: countEdits2 }),
        );
        expect(plan.statements.join("\n")).toMatch(/__new_users/);
        const db2 = yield* Client.make(Database.make("app", { users: users2, posts }));
        expect(yield* db2.select({ name: users2.name }).from(users2).orderBy(users2.id)).toEqual([
          { name: "Ada" },
          { name: "Bob" },
        ]);
        // The trigger was recreated.
        yield* db2.update(users2).set({ name: "Bobby" }).where(eq(users2.id, 2));
        expect(
          yield* db2.select({ edits: users2.edits }).from(users2).where(eq(users2.id, 2)).one(),
        ).toEqual({ edits: 1 });
        // The posts -> users foreign key still holds.
        const err = yield* failure(db2.deleteFrom(users2).where(eq(users2.id, 2)));
        expect(err._tag).toBe("ForeignKeyViolation");
      }));

    test("a rebuild that would break a foreign key fails with ForeignKeyError and changes nothing", () =>
      Effect.gen(function* () {
        yield* rawQuery(`INSERT INTO users (name) VALUES ('Ada')`);
        yield* rawQuery(`INSERT INTO posts (author_id, title) VALUES (1, 'Hi')`);
        // Point posts.author_id at a table where id 1 does not exist.
        const authors = Table.make("authors", { id: Column.integer().autoIncrement() });
        const posts2 = Table.make("posts", {
          id: Column.integer().autoIncrement(),
          authorId: Column.integer()
            .named("author_id")
            .references(() => authors.id),
          title: Column.text(),
        });
        const err = yield* failure(
          Migrator.apply(Database.make("app", { users, authors, posts: posts2, countEdits })),
        );
        expect(err._tag).toBe("ForeignKeyError");
        const tables = yield* rawQuery<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE name = 'authors'`,
        );
        expect(tables).toEqual([]);
      }));
  });
};
