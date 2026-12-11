/**
 * Errors: constraint violations surface as typed `SqlError`s, encode and
 * decode failures as `EncodeError` / `DecodeError`, missing rows as
 * `NotFoundError`. A failed statement leaves the data as it was.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { count, eq, sql } from "@effect-orm/core";
import { failure, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const errors = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("errors", () => {
    seeded(
      "a unique violation is a SqlError and inserts nothing",
      (db, s) =>
        Effect.gen(function* () {
          const err = yield* failure(
            db.insert(s.users).values([
              { name: "New", email: "new@example.com" },
              { name: "Dup", email: "ada@example.com" },
            ]),
          );
          expect(err._tag).toBe("SqlError");
          expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
        }),
      ["B3"],
    );

    seeded("a unique violation on update is a SqlError", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.update(s.users).set({ email: "ada@example.com" }).where(eq(s.users.name, "Bob")),
        );
        expect(err._tag).toBe("SqlError");
      }),
    );

    seeded("a primary key violation is a SqlError", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(s.users).values({ id: 1, name: "X", email: "x@x" }));
        expect(err._tag).toBe("SqlError");
      }),
    );

    seeded(
      "a foreign key violation on insert is a SqlError",
      (db, s) =>
        Effect.gen(function* () {
          const err = yield* failure(db.insert(s.posts).values({ authorId: 999, title: "orphan" }));
          expect(err._tag).toBe("SqlError");
          expect(yield* db.select({ n: count() }).from(s.posts).one()).toEqual({ n: 5 });
        }),
      ["B3"],
    );

    seeded(
      "deleting a referenced row is a SqlError",
      (db, s) =>
        Effect.gen(function* () {
          const err = yield* failure(db.deleteFrom(s.users).where(eq(s.users.name, "Ada")));
          expect(err._tag).toBe("SqlError");
          expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
        }),
      ["B3"],
    );

    test("a NOT NULL violation from raw SQL is a SqlError", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(db.sql.unsafe(`INSERT INTO users (name) VALUES ('x')`));
        expect(err._tag).toBe("SqlError");
      }));

    test("a value that fails its column schema is an EncodeError, and nothing runs", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(s.users).values({ name: "Ada", email: "a@x", age: 1.5 }),
        );
        expect(err._tag).toBe("EncodeError");
        if (err._tag === "EncodeError") expect(err.sql).toMatch(/INSERT INTO/);
        expect(yield* db.select().from(s.users)).toEqual([]);
      }));

    test("an encode failure in a where clause is an EncodeError", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.select().from(s.users).where(eq(s.users.age, 0.5)));
        expect(err._tag).toBe("EncodeError");
      }));

    seeded("a raw expression with the wrong schema is a DecodeError carrying the SQL", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.select({ n: sql`${s.users.name}`.as(Schema.Number) }).from(s.users),
        );
        expect(err._tag).toBe("DecodeError");
        if (err._tag === "DecodeError") expect(err.sql).toMatch(/SELECT/);
      }),
    );

    seeded("one() on no rows is a NotFoundError carrying the SQL", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.select().from(s.users).where(eq(s.users.email, "nobody@x")).one(),
        );
        expect(err._tag).toBe("NotFoundError");
        if (err._tag === "NotFoundError") expect(err.sql).toMatch(/LIMIT/);
      }),
    );

    test("a syntax error in raw SQL is a SqlError", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.select({ x: sql`this is not sql`.as(Schema.Number) }).from(s.users),
        );
        expect(err._tag).toBe("SqlError");
      }));

    test("errors can be recovered from by tag", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
        const result = yield* db
          .insert(s.users)
          .values({ name: "Ada", email: "a@x" })
          .pipe(
            Effect.as("inserted"),
            Effect.catchTag("SqlError", () => Effect.succeed("duplicate")),
          );
        expect(result).toBe("duplicate");
      }));
  });
};
