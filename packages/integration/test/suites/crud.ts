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
    test("inserts one row and returns it decoded, with defaults applied", (db, s) =>
      Effect.gen(function* () {
        const before = DateTime.nowUnsafe();
        const [row] = yield* db
          .insert(s.users)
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

    test("returning().one() and first() give the first row of a write", (db, s) =>
      Effect.gen(function* () {
        const insert = db.insert(s.users).values([
          { name: "A", email: "a@x" },
          { name: "B", email: "b@x" },
        ]);
        expect(yield* insert.returning({ name: s.users.name }).one()).toEqual({ name: "A" });
        // Only the result is cut short, not the write.
        expect(yield* db.count(s.users)).toBe(2);

        const rename = (id: number) =>
          db.update(s.users).set({ name: "C" }).where(eq(s.users.id, id)).returning({
            id: s.users.id,
          });
        expect(yield* rename(1).first()).toEqual(Option.some({ id: 1 }));
        expect(yield* rename(99).first()).toEqual(Option.none());
        const missing = yield* Effect.flip(rename(99).one());
        expect(missing._tag).toBe("NoSuchElementError");
        expect(missing.message).toContain('UPDATE "users"');
      }));

    test("inserts many rows in one statement and returns them in order", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.users)
          .values([
            { name: "A", email: "a@x" },
            { name: "B", email: "b@x", age: 2 },
            { name: "C", email: "c@x", isAdmin: true },
          ])
          .returning({ id: s.users.id, name: s.users.name });
        expect(rows).toEqual([
          { id: 1, name: "A" },
          { id: 2, name: "B" },
          { id: 3, name: "C" },
        ]);
      }));

    test("fills columns one row omits with their defaults when another row provides them", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.defaults)
          .values([{ int: 1, text: "one" }, { real: 2.5 }, {}])
          .returning({ int: s.defaults.int, text: s.defaults.text, real: s.defaults.real });
        expect(rows).toEqual([
          { int: 1, text: "one", real: 1.5 },
          { int: 7, text: "it's", real: 2.5 },
          { int: 7, text: "it's", real: 1.5 },
        ]);
      }));

    test("inserts DEFAULT VALUES when every column is defaulted", (db, s) =>
      Effect.gen(function* () {
        const [row] = yield* db.insert(s.defaults).values({}).returning();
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

    test("evaluates defaultFn once per row", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.defaults)
          .values([{}, {}, { fnText: "explicit" }])
          .returning({ fnText: s.defaults.fnText });
        const [a, b, c] = rows.map((r) => r.fnText);
        expect(a).not.toEqual(b);
        expect(c).toBe("explicit");
      }));

    test("an insert without returning yields nothing", (db, s) =>
      Effect.gen(function* () {
        const result = yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
        expect(result).toBeUndefined();
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 1 });
      }));

    test("returning selects expressions over the inserted row", (db, s) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(s.users)
          .values({ name: "Ada", email: "ada@example.com" })
          .returning({
            id: s.users.id,
            shout: sql`upper(${s.users.name})`.as(Schema.String),
          });
        expect(row).toEqual({ id: 1, shout: "ADA" });
      }));

    test("explicit primary keys are kept", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.users).values({ id: 42, name: "Ada", email: "a@x" });
        expect(yield* db.select({ id: s.users.id }).from(s.users)).toEqual([{ id: 42 }]);
      }));

    test("rows that omit an autoIncrement key another row provides get generated keys", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.users)
          .values([
            { id: 100, name: "A", email: "a@x" },
            { name: "B", email: "b@x" },
          ])
          .returning({ id: s.users.id, name: s.users.name });
        expect(rows[0]).toEqual({ id: 100, name: "A" });
        expect(Array.getUnsafe(rows, 1).name).toBe("B");
        expect(Array.getUnsafe(rows, 1).id).toBeTypeOf("number");
      }));

    test("stores quotes, unicode and empty strings verbatim", (db, s) =>
      Effect.gen(function* () {
        const names = ["O'Brien", 'say "hi"', "", "ünïcødé 🚀", "back\\slash", "new\nline", "%_"];
        yield* db.insert(s.users).values(names.map((name, i) => ({ name, email: `${i}@x` })));
        const rows = yield* db.select({ name: s.users.name }).from(s.users).orderBy(s.users.id);
        expect(rows.map((r) => r.name)).toEqual(names);
      }));

    test("inserts many rows (500) in one statement", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .insert(s.users)
          .values(
            globalThis.Array.from({ length: 500 }, (_, i) => ({ name: `u${i}`, email: `u${i}@x` })),
          );
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 500 });
      }));
  });

  describe("upsert", () => {
    seeded("onConflictDoNothing skips conflicting rows and inserts the rest", (db, s) =>
      Effect.gen(function* () {
        const inserted = yield* db
          .insert(s.users)
          .values([
            { name: "Dup", email: "ada@example.com" },
            { name: "New", email: "new@example.com" },
          ])
          .onConflictDoNothing()
          .returning({ name: s.users.name });
        expect(inserted).toEqual([{ name: "New" }]);
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 5 });
      }),
    );

    seeded("onConflictDoNothing with a target", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .insert(s.users)
          .values({ name: "Dup", email: "ada@example.com" })
          .onConflictDoNothing({ target: s.users.email });
        const ada = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(eq(s.users.email, "ada@example.com"))
          .one();
        expect(ada.name).toBe("Ada");
      }),
    );

    seeded("onConflictDoUpdate updates from excluded()", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(s.users)
          .values([
            { name: "Ada Lovelace", email: "ada@example.com", age: 37 },
            { name: "Eve", email: "eve@example.com" },
          ])
          .onConflictDoUpdate({
            target: s.users.email,
            set: { name: excluded(s.users.name), age: excluded(s.users.age) },
          })
          .returning({ id: s.users.id, name: s.users.name, age: s.users.age });
        // The conflicting row may use up a sequence value, so the id of Eve is only "new".
        expect(rows[0]).toEqual({ id: 1, name: "Ada Lovelace", age: Option.some(37) });
        expect(rows[1]).toMatchObject({ name: "Eve", age: Option.none() });
        expect(Array.getUnsafe(rows, 1).id).toBeGreaterThan(4);
      }),
    );

    seeded("onConflictDoUpdate with a constant and an expression over the existing row", (db, s) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(s.posts)
          .values({ id: 1, authorId: 1, title: "ignored" })
          .onConflictDoUpdate({
            target: s.posts.id,
            set: { status: "archived", views: sql`${s.posts.views} + 1`.as(Schema.Finite) },
          })
          .returning({ title: s.posts.title, status: s.posts.status, views: s.posts.views });
        expect(row).toEqual({ title: "Effect", status: "archived", views: 101 });
      }),
    );
  });

  describe("update", () => {
    seeded("updates matching rows with values", (db, s, { bob }) =>
      Effect.gen(function* () {
        yield* db.update(s.users).set({ bio: "Builder", age: 26 }).where(eq(s.users.id, bob.id));
        const row = yield* db.select().from(s.users).where(eq(s.users.id, bob.id)).one();
        expect(row).toMatchObject({
          name: "Bob",
          bio: Option.some("Builder"),
          age: Option.some(26),
        });
        // Other rows are untouched.
        const others = yield* db
          .select({ bio: s.users.bio })
          .from(s.users)
          .where(inArray(s.users.name, ["Ada", "Cy"]))
          .orderBy(s.users.id);
        expect(others).toEqual([{ bio: Option.some("Mathematician") }, { bio: Option.some("hi") }]);
      }),
    );

    seeded("updates with expressions over the row", (db, s) =>
      Effect.gen(function* () {
        yield* db
          .update(s.posts)
          .set({ views: sql`${s.posts.views} * 2 + 1`.as(Schema.Finite), title: s.posts.title })
          .where(gt(s.posts.views, 20));
        const rows = yield* db
          .select({ title: s.posts.title, views: s.posts.views })
          .from(s.posts)
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.views)).toEqual([201, 10, 0, 101, 61]);
      }),
    );

    seeded("sets columns to null", (db, s, { ada }) =>
      Effect.gen(function* () {
        yield* db
          .update(s.users)
          .set({ bio: Option.none(), age: Option.none() })
          .where(eq(s.users.id, ada.id));
        const row = yield* db
          .select({ bio: s.users.bio, age: s.users.age })
          .from(s.users)
          .where(eq(s.users.id, ada.id))
          .one();
        expect(row).toEqual({ bio: Option.none(), age: Option.none() });
      }),
    );

    seeded("encodes values through the column schema (boolean, timestamp)", (db, s) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2020-01-02T03:04:05.678Z");
        yield* db.update(s.users).set({ isAdmin: true, createdAt: at }).all();
        const users = yield* db.select({ a: s.users.isAdmin, c: s.users.createdAt }).from(s.users);
        expect(Array.dedupe(users.map((u) => u.a))).toEqual([true]);
        expect(users.every((u) => DateTime.toEpochMillis(u.c) === DateTime.toEpochMillis(at))).toBe(
          true,
        );
      }),
    );

    seeded("all() updates every row", (db, s) =>
      Effect.gen(function* () {
        yield* db.update(s.posts).set({ status: "archived" }).all();
        const statuses = yield* db.selectDistinct({ status: s.posts.status }).from(s.posts);
        expect(statuses).toEqual([{ status: "archived" }]);
      }),
    );

    seeded("several where() calls are combined with AND", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .update(s.posts)
          .set({ status: "archived" })
          .where(eq(s.posts.authorId, 1))
          .where(gt(s.posts.views, 20))
          .returning({ title: s.posts.title });
        expect(
          Array.sort(
            rows.map((r) => r.title),
            Order.String,
          ),
        ).toEqual(["Effect", "SQL"]);
      }),
    );

    seeded("returning() gives the updated rows; no match gives []", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .update(s.users)
          .set({ name: "Robert" })
          .where(eq(s.users.name, "Bob"))
          .returning();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ name: "Robert", email: "bob@example.com" });
        const none = yield* db
          .update(s.users)
          .set({ name: "x" })
          .where(eq(s.users.name, "Nobody"))
          .returning();
        expect(none).toEqual([]);
      }),
    );
  });

  describe("delete", () => {
    seeded("deletes matching rows", (db, s) =>
      Effect.gen(function* () {
        yield* db.deleteFrom(s.comments).where(eq(s.comments.body, "Nice"));
        const rows = yield* db
          .select({ body: s.comments.body })
          .from(s.comments)
          .orderBy(asc(s.comments.id));
        expect(rows).toEqual([{ body: "+1" }, { body: "Welcome" }]);
      }),
    );

    seeded("returning() gives the deleted rows", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .deleteFrom(s.comments)
          .where(eq(s.comments.postId, 1))
          .returning({ body: s.comments.body });
        expect(
          Array.sort(
            rows.map((r) => r.body),
            Order.String,
          ),
        ).toEqual(["+1", "Nice"]);
        expect(yield* db.select({ n: count() }).from(s.comments).one()).toEqual({ n: 1 });
      }),
    );

    seeded("all() deletes every row", (db, s) =>
      Effect.gen(function* () {
        yield* db.deleteFrom(s.comments).all();
        expect(yield* db.select().from(s.comments)).toEqual([]);
      }),
    );

    seeded("a delete without returning yields nothing and leaves other tables alone", (db, s) =>
      Effect.gen(function* () {
        const result = yield* db.deleteFrom(s.comments).where(eq(s.comments.id, 1));
        expect(result).toBeUndefined();
        expect(yield* rawQuery(`SELECT count(*) AS n FROM users`)).toHaveLength(1);
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
      }),
    );
  });

  describe("tables and columns by name", () => {
    seeded("an adapter that knows only names reads and writes rows", (db, s) =>
      Effect.gen(function* () {
        const users = yield* Effect.fromOption(Database.table(s.app, "users"));
        const column = (name: string) => Effect.fromOption(Table.column(users, name));
        // By key or by SQL name.
        expect(yield* column("isAdmin")).toBe(yield* column("is_admin"));
        expect(Option.isNone(Database.table(s.app, "nope"))).toBe(true);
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
