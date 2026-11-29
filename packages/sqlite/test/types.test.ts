/**
 * Type-level tests, checked by `tsc` (npm run check). Every `@ts-expect-error`
 * asserts that a mistake is rejected at compile time. Nothing here runs.
 */
import type * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { Orm, Table } from "@effect-orm/core";
import { Column } from "../src/index.ts";
import { type makeDb, PostMeta, posts, users } from "./schema.ts";

type Db = Effect.Success<typeof makeDb>;
type Success<E> = E extends Effect.Effect<infer A, any, any> ? A : never;
type Failure<E> = E extends Effect.Effect<any, infer Err, any> ? Err : never;

type User = Table.Select<typeof users>;
type Post = Table.Select<typeof posts>;

describe("types", () => {
  it("compiles", () => {});
});

// The checks live in a function that is never called.
export const typeTests = (db: Db) => {
  // --- Row types -------------------------------------------------------------

  expectTypeOf<User>().toEqualTypeOf<{
    readonly id: number;
    readonly name: string;
    readonly email: string;
    readonly isAdmin: boolean;
    readonly bio: string | null;
    readonly createdAt: DateTime.Utc;
  }>();

  expectTypeOf<Table.Insert<typeof users>>().toEqualTypeOf<{
    readonly name: string;
    readonly email: string;
    readonly id?: number;
    readonly isAdmin?: boolean;
    readonly bio?: string | null;
    readonly createdAt?: DateTime.Utc;
  }>();

  expectTypeOf<Post["status"]>().toEqualTypeOf<"draft" | "published">();
  expectTypeOf<Post["meta"]>().toEqualTypeOf<typeof PostMeta.Type>();

  // --- Derived schemas: the Encoded side is the database row --------------------

  const UserRow = Table.selectSchema(users);
  expectTypeOf<Schema.Schema.Type<typeof UserRow>>().toEqualTypeOf<User>();
  const UserInsert = Table.insertSchema(users);
  expectTypeOf<typeof UserInsert.Type>().toEqualTypeOf<Table.Insert<typeof users>>();

  // --- Column definitions ----------------------------------------------------

  // @ts-expect-error a foreign key must have the same type as the referenced column
  Column.text().references(() => users.id);
  // @ts-expect-error typed defaults
  Column.boolean().default("yes");

  // --- Relations -------------------------------------------------------------

  Orm.make(
    { users, posts },
    {
      // @ts-expect-error `to` must have the same type as `from` (name is a string, authorId a number)
      posts: (r) => ({ author: r.one("users", { from: "authorId", to: "name" }) }),
    },
  );
  Orm.make(
    { users, posts },
    {
      // @ts-expect-error unknown target table
      posts: (r) => ({ author: r.one("authors", { from: "authorId", to: "id" }) }),
    },
  );
  Orm.make(
    { users, posts },
    {
      // @ts-expect-error unknown column on the owning table
      posts: (r) => ({ author: r.one("users", { from: "writerId", to: "id" }) }),
    },
  );
  // @ts-expect-error tables must be registered under their own name
  Orm.make({ people: users });

  // --- findMany ----------------------------------------------------------------

  const all = db.users.findMany();
  expectTypeOf<Success<typeof all>>().toEqualTypeOf<ReadonlyArray<User>>();
  expectTypeOf<Failure<typeof all>>().toEqualTypeOf<SqlError | Schema.SchemaError>();

  const nested = db.posts.findMany({ with: { author: { with: { posts: true } }, reviewer: true } });
  expectTypeOf<Success<typeof nested>[number]["title"]>().toEqualTypeOf<string>();
  expectTypeOf<Success<typeof nested>[number]["author"]["name"]>().toEqualTypeOf<string>();
  expectTypeOf<Success<typeof nested>[number]["author"]["posts"]>().toEqualTypeOf<
    ReadonlyArray<Post>
  >();
  expectTypeOf<Success<typeof nested>[number]["reviewer"]>().toEqualTypeOf<User | null>();

  // @ts-expect-error not a relation
  db.posts.findMany({ with: { comments: true } });
  // @ts-expect-error not a relation, one level down
  db.posts.findMany({ with: { author: { with: { comments: true } } } });

  // Filters are typed by column
  db.posts.findMany({ where: { views: Orm.gt(1), status: "published", reviewerId: null } });
  // @ts-expect-error views is a number
  db.posts.findMany({ where: { views: "many" } });
  // @ts-expect-error status is "draft" | "published"
  db.posts.findMany({ where: { status: "archived" } });
  // @ts-expect-error operators are typed too
  db.posts.findMany({ where: { views: Orm.gt("1") } });
  // @ts-expect-error authorId is not nullable
  db.posts.findMany({ where: { authorId: null } });
  // @ts-expect-error unknown column
  db.posts.findMany({ where: { nope: 1 } });
  // @ts-expect-error orderBy is by column
  db.posts.findMany({ orderBy: { nope: "asc" } });
  // Fragments get typed column identifiers
  db.posts.findMany({ where: (c, sql) => sql`${c.views} > ${1}` });
  // @ts-expect-error unknown column identifier
  db.posts.findMany({ where: (c, sql) => sql`${c.nope} > ${1}` });

  // --- findFirst / findById ----------------------------------------------------

  expectTypeOf<Success<ReturnType<typeof db.users.findFirst<{}>>>>().toEqualTypeOf<
    Option.Option<User>
  >();

  const byId = db.users.findById(1, { with: { posts: true } });
  expectTypeOf<Success<typeof byId>["posts"]>().toEqualTypeOf<ReadonlyArray<Post>>();
  expectTypeOf<Failure<typeof byId>>().toEqualTypeOf<
    SqlError | Schema.SchemaError | Cause.NoSuchElementError
  >();
  // @ts-expect-error the primary key is a number
  db.users.findById("1");

  // --- insert / update / delete ------------------------------------------------

  expectTypeOf<Success<ReturnType<typeof db.users.insert>>>().toEqualTypeOf<User>();
  // @ts-expect-error email is required
  db.users.insert({ name: "Ada" });
  // @ts-expect-error wrong type
  db.users.insert({ name: "Ada", email: "a@b.c", isAdmin: "yes" });
  // @ts-expect-error unknown column
  db.users.insert({ name: "Ada", email: "a@b.c", nope: 1 });
  // @ts-expect-error json columns are typed by their schema
  db.posts.insert({ authorId: 1, title: "t", meta: { tags: [1] } });

  db.posts.update({ id: 1 }, { views: 2 });
  db.posts.update(Orm.all, { views: 0 });
  // @ts-expect-error a filter (or Orm.all) is required
  db.posts.update({ views: 2 });
  // @ts-expect-error wrong type in values
  db.posts.update({ id: 1 }, { views: "many" });
  // @ts-expect-error a filter (or Orm.all) is required
  db.posts.delete();
};
