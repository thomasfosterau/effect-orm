/**
 * Errors: constraint violations surface as `DatabaseError` violations naming
 * the constraint (the same name on every dialect), other database failures
 * as `SqlError`s with `effect/sql`'s typed reason, encode and
 * decode failures as `EncodeError` / `DecodeError`, missing rows as
 * `Cause.NoSuchElementError`. A failed statement leaves the data as it was.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { assert, describe, expect } from "vite-plus/test";
import * as Exit from "effect/Exit";
import {
  Constraint,
  count,
  Database,
  DatabaseError,
  DecodeError,
  EncodeError,
  eq,
  gte,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import { failure, type Harness, setup, test as registerTest, plain } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

class EmailTaken extends Schema.TaggedError<EmailTaken>()("EmailTaken", {
  email: Schema.String,
}) {}
class NoSuchAuthor extends Schema.TaggedError<NoSuchAuthor>()("NoSuchAuthor", {}) {}

/** Table-level constraints: a composite key, a named unique and a check. */
const makeMemberships = (h: Harness) => {
  const c = h.columns;
  const memberships = Table.make(
    "memberships",
    {
      teamId: c.integer().named("team_id"),
      userId: c.integer().named("user_id"),
      handle: c.text(),
      seats: c.integer(),
    },
    (t) => [
      Constraint.primaryKey({ columns: [t.teamId, t.userId] }),
      Constraint.unique("memberships_handle_unique").on(t.teamId, t.handle),
      Constraint.check("memberships_seats_check", gte(t.seats, 0)),
    ],
  );
  return { memberships, teams: Database.make("teams", { memberships }) };
};

export const errors = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("errors", () => {
    seeded(
      "a unique violation is a UniqueViolation naming the constraint, and inserts nothing",
      (db, s) =>
        Effect.gen(function* () {
          const err = yield* failure(
            db.insert(s.users).values([
              { name: "New", email: "new@example.com" },
              { name: "Dup", email: "ada@example.com" },
            ]),
          );
          if (err._tag !== "UniqueViolation") return expect.fail(`got ${err._tag}`);
          expect(err.constraint).toEqual(Option.some("users_email_key"));
          expect(err.table).toEqual(Option.some("users"));
          expect(err.columns).toEqual(["email"]);
          expect(err.cause._tag).toBe("SqlError");
          expect(err.message).toMatch(/unique/i);
          expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
        }),
    );

    seeded("a unique violation on update is a UniqueViolation", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.update(s.users).set({ email: "ada@example.com" }).where(eq(s.users.name, "Bob")),
        );
        expect(err._tag).toBe("UniqueViolation");
        if (err._tag === "UniqueViolation")
          expect(err.constraint).toEqual(Option.some("users_email_key"));
      }),
    );

    seeded("a primary key violation is a UniqueViolation on <table>_pkey", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(s.users).values({ id: 1, name: "X", email: "x@x" }));
        if (err._tag !== "UniqueViolation") return expect.fail(`got ${err._tag}`);
        expect(err.constraint).toEqual(Option.some("users_pkey"));
        expect(err.columns).toEqual(["id"]);
      }),
    );

    seeded("a foreign key violation on insert is a ForeignKeyViolation", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.insert(s.posts).values({ authorId: 999, title: "orphan" }));
        if (err._tag !== "ForeignKeyViolation") return expect.fail(`got ${err._tag}`);
        // SQLite does not say which foreign key failed.
        if (h.dialect.name === "postgres") {
          expect(err.constraint).toEqual(Option.some("posts_author_id_fkey"));
          expect(err.table).toEqual(Option.some("posts"));
          expect(err.columns).toEqual(["author_id"]);
        }
        expect(yield* db.select({ n: count() }).from(s.posts).one()).toEqual({ n: 5 });
      }),
    );

    seeded("deleting a referenced row is a ForeignKeyViolation", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(db.deleteFrom(s.users).where(eq(s.users.name, "Ada")));
        if (err._tag !== "ForeignKeyViolation") return expect.fail(`got ${err._tag}`);
        if (h.dialect.name === "postgres") expect(plain(err.table)).toMatch(/^(posts|comments)$/);
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
      }),
    );

    seeded("a NOT NULL violation is a NotNullViolation naming the column", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db
            .update(s.users)
            // An expression, so the column's schema does not reject the NULL first.
            .set({ name: sql`NULL`.as(Schema.String) })
            .where(eq(s.users.name, "Bob")),
        );
        if (err._tag !== "NotNullViolation") return expect.fail(`got ${err._tag}`);
        expect(err.table).toEqual(Option.some("users"));
        expect(err.columns).toEqual(["name"]);
      }),
    );

    seeded("a write in .returning() and db.batch is classified too", (db, s) =>
      Effect.gen(function* () {
        const ret = yield* failure(
          db.insert(s.users).values({ name: "Dup", email: "bob@example.com" }).returning(),
        );
        expect(ret._tag).toBe("UniqueViolation");
        const batch = yield* failure(
          db.batch([
            db.insert(s.users).values({ name: "Eve", email: "eve@example.com" }),
            db.insert(s.users).values({ name: "Dup", email: "cy@example.com" }),
          ]),
        );
        if (batch._tag !== "UniqueViolation") return expect.fail(`got ${batch._tag}`);
        expect(batch.constraint).toEqual(Option.some("users_email_key"));
        expect(yield* db.select({ n: count() }).from(s.users).one()).toEqual({ n: 4 });
      }),
    );

    seeded("mapConstraint turns named violations into domain errors", (db, s) =>
      Effect.gen(function* () {
        const insert = (email: string, authorId: number) =>
          db
            .transaction(
              Effect.gen(function* () {
                const [u] = yield* db.insert(s.users).values({ name: "N", email }).returning();
                assert.isDefined(u);
                yield* db.insert(s.posts).values({ authorId: authorId || u.id, title: "t" });
              }),
            )
            .pipe(
              DatabaseError.mapConstraint({
                users_email_key: () => new EmailTaken({ email }),
                posts_author_id_fkey: () => new NoSuchAuthor(),
              }),
            );
        const taken = yield* failure(insert("ada@example.com", 0));
        expect(taken).toBeInstanceOf(EmailTaken);
        if (h.dialect.name === "postgres") {
          expect(yield* failure(insert("new@example.com", 999))).toBeInstanceOf(NoSuchAuthor);
        }
        // Unmapped violations and successes pass through.
        expect(yield* Effect.exit(insert("fresh@example.com", 0))).toEqual(Exit.void);
      }),
    );

    registerTest(h, "table-level constraints are named on every dialect", () =>
      Effect.gen(function* () {
        const { memberships, teams } = makeMemberships(h);
        const db = yield* setup(h, teams);
        yield* db.insert(memberships).values({ teamId: 1, userId: 1, handle: "ada", seats: 1 });
        const pk = yield* failure(
          db.insert(memberships).values({ teamId: 1, userId: 1, handle: "bob", seats: 1 }),
        );
        if (pk._tag !== "UniqueViolation") return expect.fail(`got ${pk._tag}`);
        expect(pk.constraint).toEqual(Option.some("memberships_pkey"));
        expect(Arr.sort(pk.columns, Order.String)).toEqual(["team_id", "user_id"]);
        const unique = yield* failure(
          db.insert(memberships).values({ teamId: 1, userId: 2, handle: "ada", seats: 1 }),
        );
        if (unique._tag !== "UniqueViolation") return expect.fail(`got ${unique._tag}`);
        expect(unique.constraint).toEqual(Option.some("memberships_handle_unique"));
        const check = yield* failure(
          db.insert(memberships).values({ teamId: 1, userId: 3, handle: "cy", seats: -1 }),
        );
        if (check._tag !== "CheckViolation") return expect.fail(`got ${check._tag}`);
        expect(check.constraint).toEqual(Option.some("memberships_seats_check"));
      }),
    );

    if (h.dialect.name === "postgres") {
      test("an exclusion constraint violation is an ExclusionViolation", (db, s) =>
        Effect.gen(function* () {
          yield* db.sql.unsafe(
            `ALTER TABLE users ADD CONSTRAINT users_name_excl EXCLUDE USING btree (name WITH =)`,
          );
          yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
          const err = yield* failure(db.insert(s.users).values({ name: "Ada", email: "b@x" }));
          if (err._tag !== "ExclusionViolation") return expect.fail(`got ${err._tag}`);
          expect(err.constraint).toEqual(Option.some("users_name_excl"));
        }));
    }

    test("a NOT NULL violation from raw SQL stays a SqlError", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(db.sql.unsafe(`INSERT INTO users (name) VALUES ('x')`));
        expect(err._tag).toBe("SqlError");
        expect(err.reason._tag).toBe("ConstraintError");
        // ...which fromSqlError classifies on request.
        const v = DatabaseError.fromSqlError(err, h.dialect);
        expect(v?._tag).toBe("NotNullViolation");
        expect(v?.columns).toEqual(["email"]);
      }));

    test("violations survive a round trip through their schema", (db, s) =>
      Effect.gen(function* () {
        yield* db.insert(s.users).values({ name: "Ada", email: "a@x" });
        const err = yield* failure(db.insert(s.users).values({ name: "Ada", email: "a@x" }));
        if (!DatabaseError.isConstraintViolation(err)) return expect.fail(`got ${err._tag}`);
        const codec = Schema.toCodecJson(DatabaseError.ConstraintViolation);
        const back = Schema.decodeUnknownSync(codec)(
          JSON.parse(JSON.stringify(Schema.encodeSync(codec)(err))),
        );
        expect(back).toBeInstanceOf(DatabaseError.UniqueViolation);
        expect(back.constraint).toEqual(Option.some("users_email_key"));
        expect(back.columns).toEqual(["email"]);
        expect(DatabaseError.isConstraintViolation(back)).toBe(true);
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

    seeded("one() on no rows is a NoSuchElementError naming the SQL", (db, s) =>
      Effect.gen(function* () {
        const none = db.select().from(s.users).where(eq(s.users.email, "nobody@x")).one();
        const err = yield* failure(none);
        expect(err._tag).toBe("NoSuchElementError");
        expect(Cause.isNoSuchElementError(err)).toBe(true);
        expect(err.message).toMatch(/LIMIT/);
        // Handlers written for effect/sql's SqlSchema.findOne catch it too.
        expect(yield* Effect.option(none.pipe(Effect.catchNoSuchElement))).toEqual(
          Option.some(Option.none()),
        );
      }),
    );

    test("EncodeError survives a round trip through its schema", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(s.users).values({ name: "Ada", email: "a@x", age: 1.5 }),
        );
        if (err._tag !== "EncodeError") return expect.fail(`expected EncodeError, got ${err._tag}`);
        const json = Schema.encodeSync(Schema.toCodecJson(EncodeError))(err);
        const back = Schema.decodeUnknownSync(Schema.toCodecJson(EncodeError))(
          JSON.parse(JSON.stringify(json)),
        );
        expect(back).toBeInstanceOf(EncodeError);
        expect(back.sql).toBe(err.sql);
        expect(back.message).toBe(err.message);
      }));

    seeded("DecodeError survives a round trip through its schema", (db, s) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.select({ n: sql`${s.users.name}`.as(Schema.Number) }).from(s.users),
        );
        if (err._tag !== "DecodeError") return expect.fail(`expected DecodeError, got ${err._tag}`);
        const json = Schema.encodeSync(Schema.toCodecJson(DecodeError))(err);
        const back = Schema.decodeUnknownSync(Schema.toCodecJson(DecodeError))(
          JSON.parse(JSON.stringify(json)),
        );
        expect(back).toBeInstanceOf(DecodeError);
        expect(back.sql).toBe(err.sql);
        expect(back.message).toBe(err.message);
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
            Effect.catchTag("UniqueViolation", () => Effect.succeed("duplicate")),
          );
        expect(result).toBe("duplicate");
      }));
  });
};
