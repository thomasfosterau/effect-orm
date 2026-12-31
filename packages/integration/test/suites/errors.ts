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
import { failure, type Harness, setup, test as registerTest, failureTagged } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

class EmailTaken extends Schema.TaggedError<EmailTaken>()("EmailTaken", {
  email: Schema.String,
}) {}
class NoSuchAuthor extends Schema.TaggedError<NoSuchAuthor>()("NoSuchAuthor", {}) {}

/** Table-level constraints: a composite key, a named unique and a check. */
/** Encode a value to a JSON string and decode it back, as it would cross an RPC boundary. */
const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) => {
  const wire = Schema.fromJsonString(Schema.toCodecJson(schema));
  return Schema.encodeEffect(wire)(value).pipe(Effect.flatMap(Schema.decodeEffect(wire)));
};

const makeMemberships = (h: Harness) => {
  const columns = h.columns;
  const memberships = Table.make(
    "memberships",
    {
      teamId: columns.integer().named("team_id"),
      userId: columns.integer().named("user_id"),
      handle: columns.text(),
      seats: columns.integer(),
    },
    (table) => [
      Constraint.primaryKey({ columns: [table.teamId, table.userId] }),
      Constraint.unique("memberships_handle_unique").on(table.teamId, table.handle),
      Constraint.check("memberships_seats_check", gte(table.seats, 0)),
    ],
  );
  return { memberships, teams: Database.make("teams", { memberships }) };
};

export const errors = (h: Harness) => {
  const { test, seeded } = fixture(h);

  describe("errors", () => {
    seeded(
      "a unique violation is a UniqueViolation naming the constraint, and inserts nothing",
      (db, state) =>
        Effect.gen(function* () {
          const err = yield* failureTagged(
            db.insert(state.users).values([
              { name: "New", email: "new@example.com" },
              { name: "Dup", email: "ada@example.com" },
            ]),
            "UniqueViolation",
          );
          expect(err.constraint).toEqual(Option.some("users_email_key"));
          expect(err.table).toEqual(Option.some("users"));
          expect(err.columns).toEqual(["email"]);
          expect(err.cause._tag).toBe("SqlError");
          expect(err.message).toMatch(/unique/i);
          expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 4 });
        }),
    );

    seeded("a unique violation on update is a UniqueViolation", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db
            .update(state.users)
            .set({ email: "ada@example.com" })
            .where(eq(state.users.name, "Bob")),
        );
        expect(err).toMatchObject({
          _tag: "UniqueViolation",
          constraint: Option.some("users_email_key"),
        });
      }),
    );

    seeded("a primary key violation is a UniqueViolation on <table>_pkey", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(state.users).values({ id: 1, name: "X", email: "x@x" }),
        );
        expect(err).toMatchObject({
          _tag: "UniqueViolation",
          constraint: Option.some("users_pkey"),
          columns: ["id"],
        });
      }),
    );

    seeded("a foreign key violation on insert is a ForeignKeyViolation", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(state.posts).values({ authorId: 999, title: "orphan" }),
        );
        // SQLite does not say which foreign key failed.
        expect(err).toMatchObject(
          h.dialect.name === "postgres"
            ? {
                _tag: "ForeignKeyViolation",
                constraint: Option.some("posts_author_id_fkey"),
                table: Option.some("posts"),
                columns: ["author_id"],
              }
            : { _tag: "ForeignKeyViolation" },
        );
        expect(yield* db.select({ n: count() }).from(state.posts).one()).toEqual({ n: 5 });
      }),
    );

    seeded("deleting a referenced row is a ForeignKeyViolation", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failureTagged(
          db.deleteFrom(state.users).where(eq(state.users.name, "Ada")),
          "ForeignKeyViolation",
        );
        // SQLite does not say which table refers to the row.
        expect(Option.getOrElse(err.table, () => "posts")).toMatch(/^(posts|comments)$/);
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 4 });
      }),
    );

    seeded("a NOT NULL violation is a NotNullViolation naming the column", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failureTagged(
          db
            .update(state.users)
            // An expression, so the column's schema does not reject the NULL first.
            .set({ name: sql`NULL`.as(Schema.String) })
            .where(eq(state.users.name, "Bob")),
          "NotNullViolation",
        );
        expect(err.table).toEqual(Option.some("users"));
        expect(err.columns).toEqual(["name"]);
      }),
    );

    seeded("a write in .returning() and db.batch is classified too", (db, state) =>
      Effect.gen(function* () {
        const ret = yield* failure(
          db.insert(state.users).values({ name: "Dup", email: "bob@example.com" }).returning(),
        );
        expect(ret._tag).toBe("UniqueViolation");
        const batch = yield* failureTagged(
          db.batch([
            db.insert(state.users).values({ name: "Eve", email: "eve@example.com" }),
            db.insert(state.users).values({ name: "Dup", email: "cy@example.com" }),
          ]),
          "UniqueViolation",
        );
        expect(batch.constraint).toEqual(Option.some("users_email_key"));
        expect(yield* db.select({ n: count() }).from(state.users).one()).toEqual({ n: 4 });
      }),
    );

    seeded("mapConstraint turns named violations into domain errors", (db, state) =>
      Effect.gen(function* () {
        const insert = (email: string, authorId: number) =>
          db
            .transaction(
              Effect.gen(function* () {
                const [input] = yield* db
                  .insert(state.users)
                  .values({ name: "N", email })
                  .returning();
                assert.isDefined(input);
                yield* db
                  .insert(state.posts)
                  .values({ authorId: authorId || input.id, title: "t" });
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
        // SQLite does not name the foreign key, so only Postgres maps it.
        const orphan = yield* failure(insert("new@example.com", 999));
        expect(orphan instanceof NoSuchAuthor).toBe(h.dialect.name === "postgres");
        // Unmapped violations and successes pass through.
        expect(yield* Effect.exit(insert("fresh@example.com", 0))).toEqual(Exit.void);
      }),
    );

    registerTest(h, "table-level constraints are named on every dialect", () =>
      Effect.gen(function* () {
        const { memberships, teams } = makeMemberships(h);
        const db = yield* setup(h, teams);
        yield* db.insert(memberships).values({ teamId: 1, userId: 1, handle: "ada", seats: 1 });
        const pk = yield* failureTagged(
          db.insert(memberships).values({ teamId: 1, userId: 1, handle: "bob", seats: 1 }),
          "UniqueViolation",
        );
        expect(pk.constraint).toEqual(Option.some("memberships_pkey"));
        expect(Array.sort(pk.columns, Order.String)).toEqual(["team_id", "user_id"]);
        const unique = yield* failureTagged(
          db.insert(memberships).values({ teamId: 1, userId: 2, handle: "ada", seats: 1 }),
          "UniqueViolation",
        );
        expect(unique.constraint).toEqual(Option.some("memberships_handle_unique"));
        const check = yield* failureTagged(
          db.insert(memberships).values({ teamId: 1, userId: 3, handle: "cy", seats: -1 }),
          "CheckViolation",
        );
        expect(check.constraint).toEqual(Option.some("memberships_seats_check"));
      }),
    );

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      test("an exclusion constraint violation is an ExclusionViolation", (db, state) =>
        Effect.gen(function* () {
          yield* db.sql.unsafe(
            `ALTER TABLE users ADD CONSTRAINT users_name_excl EXCLUDE USING btree (name WITH =)`,
          );
          yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
          const err = yield* failureTagged(
            db.insert(state.users).values({ name: "Ada", email: "b@x" }),
            "ExclusionViolation",
          );
          expect(err.constraint).toEqual(Option.some("users_name_excl"));
        }));
    });

    test("a NOT NULL violation from raw SQL stays a SqlError", (db) =>
      Effect.gen(function* () {
        const err = yield* failure(db.sql.unsafe(`INSERT INTO users (name) VALUES ('x')`));
        expect(err._tag).toBe("SqlError");
        expect(err.reason._tag).toBe("ConstraintError");
        // ...which fromSqlError classifies on request.
        const sqlError = DatabaseError.fromSqlError(err, h.dialect);
        expect(Option.map(sqlError, (constraintViolation) => constraintViolation._tag)).toEqual(
          Option.some("NotNullViolation"),
        );
        expect(Option.map(sqlError, (constraintViolation) => constraintViolation.columns)).toEqual(
          Option.some(["email"]),
        );
      }));

    test("violations survive a round trip through their schema", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
        const err = yield* failureTagged(
          db.insert(state.users).values({ name: "Ada", email: "a@x" }),
          "UniqueViolation",
        );
        const back = yield* roundTrip(DatabaseError.ConstraintViolation, err);
        expect(back).toBeInstanceOf(DatabaseError.UniqueViolation);
        expect(back.constraint).toEqual(Option.some("users_email_key"));
        expect(back.columns).toEqual(["email"]);
        expect(DatabaseError.isConstraintViolation(back)).toBe(true);
      }));

    test("a value that fails its column schema is an EncodeError, and nothing runs", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.insert(state.users).values({ name: "Ada", email: "a@x", age: 1.5 }),
        );
        expect(err).toMatchObject({
          _tag: "EncodeError",
          sql: expect.stringMatching(/INSERT INTO/),
        });
        expect(yield* db.select().from(state.users)).toEqual([]);
      }));

    test("an encode failure in a where clause is an EncodeError", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(db.select().from(state.users).where(eq(state.users.age, 0.5)));
        expect(err._tag).toBe("EncodeError");
      }));

    seeded(
      "a raw expression with the wrong schema is a DecodeError carrying the SQL",
      (db, state) =>
        Effect.gen(function* () {
          const err = yield* failure(
            db.select({ n: sql`${state.users.name}`.as(Schema.Finite) }).from(state.users),
          );
          expect(err).toMatchObject({ _tag: "DecodeError", sql: expect.stringMatching(/SELECT/) });
        }),
    );

    seeded("one() on no rows is a NoSuchElementError naming the SQL", (db, state) =>
      Effect.gen(function* () {
        const none = db.select().from(state.users).where(eq(state.users.email, "nobody@x")).one();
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

    test("EncodeError survives a round trip through its schema", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failureTagged(
          db.insert(state.users).values({ name: "Ada", email: "a@x", age: 1.5 }),
          "EncodeError",
        );
        const back = yield* roundTrip(EncodeError, err);
        expect(back).toBeInstanceOf(EncodeError);
        expect(back.sql).toBe(err.sql);
        expect(back.message).toBe(err.message);
      }));

    seeded("DecodeError survives a round trip through its schema", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failureTagged(
          db.select({ n: sql`${state.users.name}`.as(Schema.Finite) }).from(state.users),
          "DecodeError",
        );
        const back = yield* roundTrip(DecodeError, err);
        expect(back).toBeInstanceOf(DecodeError);
        expect(back.sql).toBe(err.sql);
        expect(back.message).toBe(err.message);
      }),
    );

    test("a syntax error in raw SQL is a SqlError", (db, state) =>
      Effect.gen(function* () {
        const err = yield* failure(
          db.select({ x: sql`this is not sql`.as(Schema.Finite) }).from(state.users),
        );
        expect(err._tag).toBe("SqlError");
      }));

    test("errors can be recovered from by tag", (db, state) =>
      Effect.gen(function* () {
        yield* db.insert(state.users).values({ name: "Ada", email: "a@x" });
        const result = yield* db
          .insert(state.users)
          .values({ name: "Ada", email: "a@x" })
          .pipe(
            Effect.as("inserted"),
            Effect.catchTag("UniqueViolation", () => Effect.succeed("duplicate")),
          );
        expect(result).toBe("duplicate");
      }));
  });
};
