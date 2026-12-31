/**
 * INSERT, UPDATE, DELETE and upserts.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { assert, describe, expect } from "vite-plus/test";
import {
  asc,
  count,
  Database,
  eq,
  excluded,
  gt,
  inArray,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import * as Schema from "effect/Schema";
import { type Harness, rawQuery } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

export const crud = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("insert", () => {
    test("inserts one row and returns it decoded, with defaults applied", (db, state) =>
      Effect.gen(function* () {
        const before = DateTime.nowUnsafe();
        const [row] = yield* db
          .insert(state.users)
          .values({ name: "Ada", email: "ada@example.com" })
          .returning();
        assert.isDefined(row);
        expect(row).toMatchObject({
          id: 1,
          name: "Ada",
          email: "ada@example.com",
          isAdmin: false,
          bio: Option.none(),
          age: Option.none(),
        });
        // A SQL default (now) close to the client's clock.
        const ms = DateTime.toEpochMillis(row.createdAt);
        expect(Math.abs(ms - DateTime.toEpochMillis(before))).toBeLessThan(60_000);
      }));

    test("returning().one() and first() give the first row of a write", (db, state) =>
      Effect.gen(function* () {
        const insert = db.insert(state.users).values([
          { name: "A", email: "a@x" },
          { name: "B", email: "b@x" },
        ]);
        expect(yield* insert.returning({ name: state.users.name }).one()).toEqual({ name: "A" });
        // Only the result is cut short, not the write.
        expect(yield* db.count(state.users)).toBe(2);

        const rename = (id: number) =>
          db.update(state.users).set({ name: "C" }).where(eq(state.users.id, id)).returning({
            id: state.users.id,
          });
        expect(yield* rename(1).first()).toEqual(Option.some({ id: 1 }));
        expect(yield* rename(99).first()).toEqual(Option.none());
        const missing = yield* Effect.flip(rename(99).one());
        expect(missing._tag).toBe("NoSuchElementError");
        expect(missing.message).toContain('UPDATE "users"');
      }));

    test("inserts many rows in one statement and returns them in order", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.users)
          .values([
            { name: "A", email: "a@x" },
            { name: "B", email: "b@x", age: 2 },
            { name: "C", email: "c@x", isAdmin: true },
          ])
          .returning({ id: state.users.id, name: state.users.name });
        expect(rows).toEqual([
          { id: 1, name: "A" },
          { id: 2, name: "B" },
          { id: 3, name: "C" },
        ]);
      }));

    test("fills columns one row omits with their defaults when another row provides them", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.defaults)
          .values([{ int: 1, text: "one" }, { real: 2.5 }, {}])
          .returning({
            int: state.defaults.int,
            text: state.defaults.text,
            real: state.defaults.real,
          });
        expect(rows).toEqual([
          { int: 1, text: "one", real: 1.5 },
          { int: 7, text: "it's", real: 2.5 },
          { int: 7, text: "it's", real: 1.5 },
        ]);
      }));

    test("inserts DEFAULT VALUES when every column is defaulted", (db, state) =>
      Effect.gen(function* () {
        const [row] = yield* db.insert(state.defaults).values({}).returning();
        assert.isDefined(row);
        expect(row).toMatchObject({
          id: 1,
          int: 7,
          text: "it's",
          bool: true,
          real: 1.5,
          maybe: Option.none(),
        });
        expect(row.fnText).toMatch(/^fn-\d+$/);
        expect(DateTime.isDateTime(row.sqlTs)).toBe(true);
      }));

    test("evaluates defaultFn once per row", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.defaults)
          .values([{}, {}, { fnText: "explicit" }])
          .returning({ fnText: state.defaults.fnText });
        const [left, right, character] = rows.map((row) => row.fnText);
        expect(left).not.toEqual(right);
        expect(character).toBe("explicit");
      }));

    test("an insert without returning yields nothing", (db, state) =>
      Effect.gen(function* () {
        const result = yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
        expect(result).toBeUndefined();
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 1 });
      }));

    test("returning selects expressions over the inserted row", (db, state) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(state.users)
          .values({ name: "Ada", email: "ada@example.com" })
          .returning({
            id: state.users.id,
            shout: sql`upper(${state.users.name})`.as(Schema.String),
          });
        expect(row).toEqual({ id: 1, shout: "ADA" });
      }));

    test("explicit primary keys are kept", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.users).values({ id: 42, name: "Ada", email: "a@x" });
        expect(yield* db.select({ id: state.users.id }).from(state.users)).toEqual([{ id: 42 }]);
      }));

    test("rows that omit an autoIncrement key another row provides get generated keys", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.users)
          .values([
            { id: 100, name: "A", email: "a@x" },
            { name: "B", email: "b@x" },
          ])
          .returning({ id: state.users.id, name: state.users.name });
        expect(rows[0]).toEqual({ id: 100, name: "A" });
        expect(Array.getUnsafe(rows, 1).name).toBe("B");
        expect(Array.getUnsafe(rows, 1).id).toBeTypeOf("number");
      }));

    test("stores quotes, unicode and empty strings verbatim", (db, state) =>
      Effect.gen(function* () {
        const names = ["O'Brien", 'say "hi"', "", "ünïcødé 🚀", "back\\slash", "new\nline", "%_"];
        yield* db
          .insert(state.users)
          .values(names.map((name, index) => ({ name, email: `${index}@x` })));
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(state.users.id);
        expect(rows.map((row) => row.name)).toEqual(names);
      }));

    test("inserts many rows (500) in one statement", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.users).values(
          globalThis.Array.from({ length: 500 }, (_, index) => ({
            name: `u${index}`,
            email: `u${index}@x`,
          })),
        );
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 500 });
      }));
  });

  describe("upsert", () => {
    seeded("onConflictDoNothing skips conflicting rows and inserts the rest", (db, state) =>
      Effect.gen(function* () {
        const inserted = yield* db
          .insert(state.users)
          .values([
            { name: "Dup", email: "ada@example.com" },
            { name: "New", email: "new@example.com" },
          ])
          .onConflictDoNothing()
          .returning({ name: state.users.name });
        expect(inserted).toEqual([{ name: "New" }]);
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 5 });
      }),
    );

    seeded("onConflictDoNothing with a target", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .insert(state.users)
          .values({ name: "Dup", email: "ada@example.com" })
          .onConflictDoNothing({ target: state.users.email });
        const ada = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(eq(state.users.email, "ada@example.com"))
          .one();
        expect(ada.name).toBe("Ada");
      }),
    );

    seeded("onConflictDoUpdate updates from excluded()", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.users)
          .values([
            { name: "Ada Lovelace", email: "ada@example.com", age: 37 },
            { name: "Eve", email: "eve@example.com" },
          ])
          .onConflictDoUpdate({
            target: state.users.email,
            set: { name: excluded(state.users.name), age: excluded(state.users.age) },
          })
          .returning({ id: state.users.id, name: state.users.name, age: state.users.age });
        // The conflicting row may use up a sequence value, so the id of Eve is only "new".
        expect(rows[0]).toEqual({ id: 1, name: "Ada Lovelace", age: Option.some(37) });
        expect(rows[1]).toMatchObject({ name: "Eve", age: Option.none() });
        expect(Array.getUnsafe(rows, 1).id).toBeGreaterThan(4);
      }),
    );

    seeded(
      "onConflictDoUpdate with a constant and an expression over the existing row",
      (db, state) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .insert(state.posts)
            .values({ id: 1, authorId: 1, title: "ignored" })
            .onConflictDoUpdate({
              target: state.posts.id,
              set: { status: "archived", views: sql`${state.posts.views} + 1`.as(Schema.Finite) },
            })
            .returning({
              title: state.posts.title,
              status: state.posts.status,
              views: state.posts.views,
            });
          expect(row).toEqual({ title: "Effect", status: "archived", views: 101 });
        }),
    );
  });

  describe("update", () => {
    seeded("updates matching rows with values", (db, state, { bob }) =>
      Effect.gen(function* () {
        yield* db
          .update(state.users)
          .set({ bio: "Builder", age: 26 })
          .where(eq(state.users.id, bob.id));
        const row = yield* db.select().from(state.users).where(eq(state.users.id, bob.id)).one();
        expect(row).toMatchObject({
          name: "Bob",
          bio: Option.some("Builder"),
          age: Option.some(26),
        });
        // Other rows are untouched.
        const others = yield* db
          .select({ bio: state.users.bio })
          .from(state.users)
          .where(inArray(state.users.name, ["Ada", "Cy"]))
          .orderBy(state.users.id);
        expect(others).toEqual([{ bio: Option.some("Mathematician") }, { bio: Option.some("hi") }]);
      }),
    );

    seeded("updates with expressions over the row", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .update(state.posts)
          .set({
            views: sql`${state.posts.views} * 2 + 1`.as(Schema.Finite),
            title: state.posts.title,
          })
          .where(gt(state.posts.views, 20));
        const rows = yield* db
          .select({ title: state.posts.title, views: state.posts.views })
          .from(state.posts)
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.views)).toEqual([201, 10, 0, 101, 61]);
      }),
    );

    seeded("sets columns to null", (db, state, { ada }) =>
      Effect.gen(function* () {
        yield* db
          .update(state.users)
          .set({ bio: Option.none(), age: Option.none() })
          .where(eq(state.users.id, ada.id));
        const row = yield* db
          .select({ bio: state.users.bio, age: state.users.age })
          .from(state.users)
          .where(eq(state.users.id, ada.id))
          .one();
        expect(row).toEqual({ bio: Option.none(), age: Option.none() });
      }),
    );

    seeded("encodes values through the column schema (boolean, timestamp)", (db, state) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2020-01-02T03:04:05.678Z");
        yield* db.update(state.users).set({ isAdmin: true, createdAt: at }).all();
        const users = yield* db
          .select({ a: state.users.isAdmin, c: state.users.createdAt })
          .from(state.users);
        expect(Array.dedupe(users.map((user) => user.a))).toEqual([true]);
        expect(
          users.every((user) => DateTime.toEpochMillis(user.c) === DateTime.toEpochMillis(at)),
        ).toBe(true);
      }),
    );

    seeded("all() updates every row", (db, state) =>
      Effect.gen(function* () {
        yield* db.update(state.posts).set({ status: "archived" }).all();
        const statuses = yield* db.selectDistinct({ status: state.posts.status }).from(state.posts);
        expect(statuses).toEqual([{ status: "archived" }]);
      }),
    );

    seeded("several where() calls are combined with AND", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .update(state.posts)
          .set({ status: "archived" })
          .where(eq(state.posts.authorId, 1))
          .where(gt(state.posts.views, 20))
          .returning({ title: state.posts.title });
        expect(
          Array.sort(
            rows.map((row) => row.title),
            Order.String,
          ),
        ).toEqual(["Effect", "SQL"]);
      }),
    );

    seeded("returning() gives the updated rows; no match gives []", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .update(state.users)
          .set({ name: "Robert" })
          .where(eq(state.users.name, "Bob"))
          .returning();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ name: "Robert", email: "bob@example.com" });
        const none = yield* db
          .update(state.users)
          .set({ name: "x" })
          .where(eq(state.users.name, "Nobody"))
          .returning();
        expect(none).toEqual([]);
      }),
    );
  });

  describe("delete", () => {
    seeded("deletes matching rows", (db, state) =>
      Effect.gen(function* () {
        yield* db.deleteFrom(state.comments).where(eq(state.comments.body, "Nice"));
        const rows = yield* db
          .select({ body: state.comments.body })
          .from(state.comments)
          .orderBy(asc(state.comments.id));
        expect(rows).toEqual([{ body: "+1" }, { body: "Welcome" }]);
      }),
    );

    seeded("returning() gives the deleted rows", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .deleteFrom(state.comments)
          .where(eq(state.comments.postId, 1))
          .returning({ body: state.comments.body });
        expect(
          Array.sort(
            rows.map((row) => row.body),
            Order.String,
          ),
        ).toEqual(["+1", "Nice"]);
        expect(yield* db.select({ n: count() }).from(state.comments).one()).toEqual({ n: 1 });
      }),
    );

    seeded("all() deletes every row", (db, state) =>
      Effect.gen(function* () {
        yield* db.deleteFrom(state.comments).all();
        expect(yield* db.select().from(state.comments)).toEqual([]);
      }),
    );

    seeded("a delete without returning yields nothing and leaves other tables alone", (db, state) =>
      Effect.gen(function* () {
        const result = yield* db.deleteFrom(state.comments).where(eq(state.comments.id, 1));
        expect(result).toBeUndefined();
        expect(yield* rawQuery(`SELECT count(*) AS n FROM users`)).toHaveLength(1);
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 4 });
      }),
    );
  });

  describe("tables and columns by name", () => {
    seeded("an adapter that knows only names reads and writes rows", (db, state) =>
      Effect.gen(function* () {
        const users = yield* Effect.fromOption(Database.table(state.app, "users"));
        const column = (name: string) => Effect.fromOption(Table.column(users, name));
        // By key or by SQL name.
        expect(yield* column("isAdmin")).toBe(yield* column("is_admin"));
        expect(Option.isNone(Database.table(state.app, "nope"))).toBe(true);
        expect(Option.isNone(Table.column(users, "nope"))).toBe(true);

        const fields = { name: "Eve", email: "eve@example.com" };
        const [eve] = yield* db.insert(users).values(fields).returning();
        expect(eve).toMatchObject({ name: "Eve", isAdmin: false });
        yield* db
          .update(users)
          .set({ bio: "new" })
          .where(eq(yield* column("email"), "eve@example.com"));
        const row = yield* db
          .select({ bio: yield* column("bio") })
          .from(users)
          .where(eq(yield* column("name"), "Eve"))
          .one();
        expect(row).toEqual({ bio: Option.some("new") });
      }),
    );
  });
};
