/**
 * What `Database.add` checks at compile time for named versions: targets
 * named against the version before, and the objects each version has. The
 * runtime half checks what only the declaration's values can tell.
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Extensions, PgSchema } from "@thomasfosterau/effect-orm-pg";

const users1 = Table.make("users", { id: Column.integer(), name: Column.text() });
const users2 = Table.make("users", {
  id: Column.integer(),
  fullName: Column.text().named("full_name"),
});
const posts = Table.make("posts", { id: Column.integer(), title: Column.text() });
const tags = Table.make("tags", { id: Column.integer() });
const accounts = Table.make("accounts", { id: Column.integer(), name: Column.text() });

const record = Database.make("app", { users: users1, posts });
const listed = Database.make("app", users1, posts);

class Failed extends Data.TaggedError("Failed")<{}> {}

describe("named versions: types", () => {
  it("the next version has the listed objects and the rest of the one before", () => {
    const firstDatabase = record.pipe(Database.add("a", { users: users2, tags }));
    expectTypeOf(firstDatabase.objects).toEqualTypeOf<{
      readonly users: typeof users2;
      readonly posts: typeof posts;
      readonly tags: typeof tags;
    }>();
    const secondDatabase = record.pipe(Database.add("b", {}, { drops: ["posts"] }));
    expectTypeOf<Database.TableNames<typeof secondDatabase>>().toEqualTypeOf<"users">();
    const thirdDatabase = record.pipe(
      Database.add("c", { accounts }, { renames: { users: "accounts" } }),
    );
    expectTypeOf<Database.TableNames<typeof thirdDatabase>>().toEqualTypeOf<"accounts" | "posts">();
    // Declared as a list of objects, whose keys are only known at run time.
    const fourthDatabase = listed.pipe(
      Database.add("d", { users: users2 }, { drops: ["posts", "users.name"] }),
    );
    expectTypeOf<Database.TableNames<typeof fourthDatabase>>().toEqualTypeOf<"users">();
  });

  it("the step is typed against both versions, and its error is the database's", () => {
    const next = record.pipe(
      Database.add(
        "names",
        { users: users2 },
        {
          drops: ["users.name", "posts"],
          run: (from, to) =>
            Effect.gen(function* () {
              const rows = yield* from.select().from(users1);
              expectTypeOf(rows).toEqualTypeOf<
                ReadonlyArray<{ readonly id: number; readonly name: string }>
              >();
              yield* from.select().from(posts);
              yield* to.insert(users2).values({ id: 1, fullName: "" });
              // @ts-expect-error `to` no longer has posts.
              yield* to.select().from(posts);

              return yield* new Failed();
            }),
        },
      ),
    );
    expectTypeOf<Extract<Database.StepError<typeof next>, Failed>>().toEqualTypeOf<Failed>();
    // The data-first form is the same.
    const first = Database.add(record, "names", { users: users2 }, { drops: ["users.name"] });
    expectTypeOf<Database.TableNames<typeof first>>().toEqualTypeOf<"users" | "posts">();
  });

  it("targets are the version before's tables and columns", () => {
    expectTypeOf(() => {
      // @ts-expect-error no such column
      record.pipe(Database.add("x", { users: users2 }, { drops: ["users.nme"] }));
      // @ts-expect-error no such table
      listed.pipe(Database.add("x", {}, { drops: ["user"] }));
      // @ts-expect-error no such column
      record.pipe(Database.add("x", { users: users2 }, { renames: { "users.nme": "fullName" } }));
      // @ts-expect-error no such column
      record.pipe(Database.add("x", { users: users2 }, { lossy: ["users.nme"] }));
    }).toBeFunction();
  });

  it("a listed table's extension must be declared, here or before", () => {
    const places = Table.make("places", { at: Column.citext() });
    const wrong = () =>
      // @ts-expect-error citext is not declared
      record.pipe(Database.add("x", { places }));
    expectTypeOf(wrong).toBeFunction();
    record.pipe(Database.add("x", { places, citext: Extensions.citext }));
    record.pipe(Database.add("x", { citext: Extensions.citext }), Database.add("y", { places }));
  });
});

describe("named versions: declarations that can't be right", () => {
  const core = PgSchema.make("core");
  const cases: ReadonlyArray<readonly [string, () => Database.AnyDatabase, RegExp]> = [
    ["an empty name", () => Database.add(record, "", {}), /needs a name/],
    [
      "a name used before",
      () => record.pipe(Database.add("a", { tags }), Database.add("a", {})),
      /same name/,
    ],
    [
      "an unnamed step after a named version",
      () => Database.add(Database.add(record, "a", {}), { users: users1 }, () => Effect.void),
      /name this one too/,
    ],
    [
      "a drop of a column that is still there",
      () => Database.add(record, "a", { users: users1 }, { drops: ["users.name"] }),
      /still has it/,
    ],
    [
      "a drop of a column of a table that is not listed",
      () => Database.add(record, "a", {}, { drops: ["users.name"] }),
      /list its table without it/,
    ],
    [
      "a drop of a table that is listed",
      () => Database.add(record, "a", { users: users2 }, { drops: ["users"] }),
      /still lists it/,
    ],
    [
      "a drop of an object there never was",
      () => Database.add(record, "a", {}, { drops: ["index:nope"] }),
      /has no "index:nope"/,
    ],
    [
      "a rename to a column that isn't there",
      () => Database.add(record, "a", { users: users2 }, { renames: { "users.name": "nope" } }),
      /with a column "nope"/,
    ],
    [
      "a rename to a table that isn't listed",
      () => Database.add(record, "a", {}, { renames: { users: "accounts" } }),
      /list the table "accounts"/,
    ],
    [
      "a rename onto a table the version before has",
      () => Database.add(record, "a", {}, { renames: { users: "posts" } }),
      /which the version before has/,
    ],
    [
      "a lossy column that is gone",
      () => Database.add(record, "a", { users: users2 }, { lossy: ["users.name"] }),
      /name it in drops/,
    ],
    [
      "a table name two Postgres schemas have",
      () =>
        Database.add(
          Database.make("app", posts, core.table("posts", { id: Column.integer() })),
          "a",
          {},
          { drops: ["posts"] },
        ),
      /"table:posts" or "table:core.posts"/,
    ],
    [
      "another object under a key that is taken",
      () => Database.add(record, "a", { users: tags }),
      /already the key of table:users/,
    ],
  ];
  it.each(cases)("%s", (_, declare, message) => {
    expect(declare).toThrow(message);
  });
});
