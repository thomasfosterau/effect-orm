/**
 * SELECT: selections, filters and operators, ordering, pagination.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import {
  and,
  asc,
  between,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  not,
  notBetween,
  notIlike,
  notInArray,
  notLike,
  or,
  sql,
} from "@thomasfosterau/effect-orm";
import { type Predicate, SqlBoolean, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import { failure, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

const names = (rows: ReadonlyArray<{ readonly name: string }>) => rows.map((row) => row.name);

export const select = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("selections", () => {
    seeded("select() returns whole decoded rows", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db.select().from(state.posts).orderBy(state.posts.id);
        expect(rows).toHaveLength(5);
        expect(rows[0]).toEqual({
          id: 1,
          authorId: 1,
          title: "Effect",
          status: "published",
          views: 100,
          rating: Option.some(4.5),
          reviewerId: Option.none(),
        });
        expect(rows[1]).toMatchObject({
          status: "draft",
          views: 10,
          rating: Option.none(),
          reviewerId: Option.some(2),
        });
      }),
    );

    seeded("select({...}) returns exactly the requested fields, under any key", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ who: state.users.name, admin: state.users.isAdmin })
          .from(state.users)
          .orderBy(state.users.id)
          .limit(2);
        expect(rows).toEqual([
          { who: "Ada", admin: true },
          { who: "Bob", admin: false },
        ]);
      }),
    );

    seeded("the same column can be selected twice", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ a: state.users.name, b: state.users.name })
          .from(state.users)
          .where(eq(state.users.id, 1))
          .one();
        expect(row).toEqual({ a: "Ada", b: "Ada" });
      }),
    );

    seeded("a whole table can be nested in a selection", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ user: state.users, n: sql`1`.as(SqlInt) })
          .from(state.users)
          .where(eq(state.users.id, 2))
          .one();
        expect(row.n).toBe(1);
        expect(row.user).toMatchObject({ id: 2, name: "Bob", bio: Option.none() });
      }),
    );

    seeded("raw sql expressions with a schema, and bound parameters", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: state.users.name,
            len: sql`length(${state.users.name})`.as(SqlInt),
            greeting: sql`${"hi, "} || ${state.users.name}`.as(Schema.String),
          })
          .from(state.users)
          .orderBy(state.users.id)
          .limit(2);
        expect(rows).toEqual([
          { name: "Ada", len: 3, greeting: "hi, Ada" },
          { name: "Bob", len: 3, greeting: "hi, Bob" },
        ]);
      }),
    );

    seeded("selectDistinct removes duplicate rows", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .selectDistinct({ status: state.posts.status })
          .from(state.posts)
          .orderBy(state.posts.status);
        expect(rows).toEqual([{ status: "draft" }, { status: "published" }]);
      }),
    );

    seeded("selectDistinct over several columns", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .selectDistinct({ author: state.posts.authorId, status: state.posts.status })
          .from(state.posts)
          .orderBy(state.posts.authorId, state.posts.status);
        expect(rows).toEqual([
          { author: 1, status: "draft" },
          { author: 1, status: "published" },
          { author: 2, status: "published" },
          { author: 3, status: "draft" },
        ]);
      }),
    );
  });

  describe("filters", () => {
    seeded("comparison operators", (db, state) => {
      const callback = (predicate: Predicate<"users">) =>
        db
          .select({ name: state.users.name })
          .from(state.users)
          .where(predicate)
          .orderBy(state.users.id);
      return Effect.gen(function* () {
        expect(names(yield* callback(eq(state.users.age, 36)))).toEqual(["Ada"]);
        expect(names(yield* callback(ne(state.users.age, 36)))).toEqual(["Bob", "Dee"]);
        expect(names(yield* callback(gt(state.users.age, 36)))).toEqual(["Dee"]);
        expect(names(yield* callback(gte(state.users.age, 36)))).toEqual(["Ada", "Dee"]);
        expect(names(yield* callback(lt(state.users.age, 36)))).toEqual(["Bob"]);
        expect(names(yield* callback(lte(state.users.age, 36)))).toEqual(["Ada", "Bob"]);
      });
    });

    seeded("comparisons between two columns", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(eq(state.posts.reviewerId, state.posts.authorId));
        expect(rows).toEqual([]);
        const more = yield* db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(gt(state.posts.views, state.posts.authorId))
          .orderBy(state.posts.id);
        expect(more.map((result) => result.id)).toEqual([1, 2, 4, 5]);
      }),
    );

    seeded("comparisons on strings, booleans and literals", (db, state) =>
      Effect.gen(function* () {
        const admins = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(eq(state.users.isAdmin, true));
        expect(names(admins)).toEqual(["Ada"]);
        const notAdmins = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(eq(state.users.isAdmin, false))
          .orderBy(state.users.id);
        expect(names(notAdmins)).toEqual(["Bob", "Cy", "Dee"]);
        const published = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(eq(state.posts.status, "published"))
          .orderBy(state.posts.id);
        expect(published.map((part) => part.title)).toEqual(["Effect", "Hello world", "SQL"]);
        const after = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(gt(state.users.name, "Bob"))
          .orderBy(state.users.id);
        expect(names(after)).toEqual(["Cy", "Dee"]);
      }),
    );

    seeded("like matches % and _ wildcards", (db, state) => {
      const callback = (pattern: string) =>
        db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(like(state.posts.title, pattern))
          .orderBy(state.posts.id);
      return Effect.gen(function* () {
        expect((yield* callback("%o%")).map((result) => result.title)).toEqual(["Hello world"]);
        expect((yield* callback("_QL")).map((result) => result.title)).toEqual(["SQL"]);
        expect((yield* callback("P%")).map((result) => result.title)).toEqual(["Prisma"]);
        expect((yield* callback("Nope%")).map((result) => result.title)).toEqual([]);
      });
    });

    seeded("inArray, including an empty list (matches nothing)", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(inArray(state.users.id, [1, 3, 99]))
          .orderBy(state.users.id);
        expect(names(rows)).toEqual(["Ada", "Cy"]);
        const none = yield* db.select().from(state.users).where(inArray(state.users.id, []));
        expect(none).toEqual([]);
        const strs = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(inArray(state.users.email, ["bob@example.com", "dee@example.com"]))
          .orderBy(state.users.id);
        expect(names(strs)).toEqual(["Bob", "Dee"]);
      }),
    );

    seeded("ilike ignores case; notLike and notIlike negate", (db, state) =>
      Effect.gen(function* () {
        const titles = (predicate: Predicate<"posts">) =>
          db
            .select({ title: state.posts.title })
            .from(state.posts)
            .where(predicate)
            .orderBy(state.posts.id)
            .pipe(Effect.map((rows) => rows.map((row) => row.title)));
        expect(yield* titles(ilike(state.posts.title, "%WORLD"))).toEqual(["Hello world"]);
        expect(yield* titles(ilike(state.posts.title, "sql"))).toEqual(["SQL"]);
        expect(yield* titles(notIlike(state.posts.title, "%r%"))).toEqual(["Effect", "SQL"]);
        expect(yield* titles(notLike(state.posts.title, "%e%"))).toEqual(["Prisma", "SQL"]);
      }),
    );

    seeded("notInArray, including an empty list (matches everything)", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(notInArray(state.users.id, [1, 3]))
          .orderBy(state.users.id);
        expect(names(rows)).toEqual(["Bob", "Dee"]);
        const all = yield* db.select().from(state.users).where(notInArray(state.users.id, []));
        expect(all).toHaveLength(4);
      }),
    );

    seeded("notBetween excludes both bounds", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: state.posts.views })
          .from(state.posts)
          .where(notBetween(state.posts.views, 10, 50))
          .orderBy(state.posts.views);
        expect(rows.map((row) => row.views)).toEqual([0, 100]);
      }),
    );

    seeded("between is inclusive", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: state.posts.views })
          .from(state.posts)
          .where(between(state.posts.views, 10, 50))
          .orderBy(state.posts.views);
        expect(rows.map((row) => row.views)).toEqual([10, 30, 50]);
      }),
    );

    seeded("isNull / isNotNull", (db, state) =>
      Effect.gen(function* () {
        const noAge = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(isNull(state.users.age));
        expect(names(noAge)).toEqual(["Cy"]);
        const withBio = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(isNotNull(state.users.bio))
          .orderBy(state.users.id);
        expect(names(withBio)).toEqual(["Ada", "Cy"]);
      }),
    );

    seeded("comparisons with NULL columns never match (SQL three-valued logic)", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(ne(state.users.age, 36))
          .orderBy(state.users.id);
        // Cy's age is NULL, so `age <> 36` is unknown and Cy is not returned.
        expect(names(rows)).toEqual(["Bob", "Dee"]);
        const notRows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(not(eq(state.users.age, 36)))
          .orderBy(state.users.id);
        expect(names(notRows)).toEqual(["Bob", "Dee"]);
      }),
    );

    seeded("and / or / not, nested", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(
            or(
              and(eq(state.posts.status, "published"), gt(state.posts.views, 50)),
              and(eq(state.posts.status, "draft"), not(eq(state.posts.authorId, 1))),
            ),
          )
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.title)).toEqual(["Effect", "Prisma"]);
      }),
    );

    seeded("and() of nothing matches everything; or() of nothing matches nothing", (db, state) =>
      Effect.gen(function* () {
        expect(
          yield* db.select({ id: state.users.id }).from(state.users).where(and()),
        ).toHaveLength(4);
        expect(yield* db.select({ id: state.users.id }).from(state.users).where(or())).toHaveLength(
          0,
        );
      }),
    );

    seeded("and() / or() of one predicate", (db, state) =>
      Effect.gen(function* () {
        const firstWhereResult = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(and(eq(state.users.id, 2)));
        const secondWhereResult = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(or(eq(state.users.id, 2)));
        expect(names(firstWhereResult)).toEqual(["Bob"]);
        expect(names(secondWhereResult)).toEqual(["Bob"]);
      }),
    );

    seeded("several where() calls are combined with AND", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .where(eq(state.posts.authorId, 1))
          .where(or(eq(state.posts.status, "draft"), gt(state.posts.views, 50)))
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.title)).toEqual(["Effect", "Drizzle"]);
      }),
    );

    seeded("predicates as selected values decode to booleans", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: state.users.name,
            known: isNotNull(state.users.age),
            admin: eq(state.users.isAdmin, true),
          })
          .from(state.users)
          .orderBy(state.users.id);
        expect(rows).toEqual([
          { name: "Ada", known: true, admin: true },
          { name: "Bob", known: true, admin: false },
          { name: "Cy", known: false, admin: false },
          { name: "Dee", known: true, admin: false },
        ]);
      }),
    );

    seeded("a selected comparison over a NULL column is NULL, not a DecodeError", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: state.users.name,
            old: gt(state.users.age, 30),
            known: isNotNull(state.users.age),
          })
          .from(state.users)
          .orderBy(state.users.id);
        expect(rows).toEqual([
          { name: "Ada", old: Option.some(true), known: true },
          { name: "Bob", old: Option.some(false), known: true },
          // `NULL > 30` is NULL: the predicate's type should allow it.
          { name: "Cy", old: Option.none(), known: false },
          { name: "Dee", old: Option.some(true), known: true },
        ]);
      }),
    );

    seeded("raw sql predicates with parameters", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(sql`lower(${state.users.name}) = ${"bob"}`.as(Schema.Boolean))
          .orderBy(state.users.id);
        expect(names(rows)).toEqual(["Bob"]);
      }),
    );

    seeded("parameters are never interpolated into SQL (injection)", (db, state) =>
      Effect.gen(function* () {
        const evil = "x' OR '1'='1";
        const rows = yield* db.select().from(state.users).where(eq(state.users.name, evil));
        expect(rows).toEqual([]);
        expect(
          yield* db
            .select()
            .from(state.users)
            .where(inArray(state.users.name, [evil, "'; DROP TABLE users; --"])),
        ).toEqual([]);
        expect(yield* db.select().from(state.users)).toHaveLength(4);
      }),
    );
  });

  describe("sql fragments", () => {
    seeded("sql.raw splices text, sql.identifier quotes a name, mapWith decodes", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            two: sql`${sql.raw("1 + 1")}`.mapWith(SqlInt),
            name: sql`${sql.identifier("users")}.${sql.identifier("name")}`.mapWith(Schema.String),
          })
          .from(state.users)
          .where(eq(state.users.id, 1))
          .one();
        expect(row).toEqual({ two: 2, name: "Ada" });
      }),
    );

    seeded("sql.join with a separator binds values and inlines expressions", (db, state) =>
      Effect.gen(function* () {
        const ids = [2, 4];
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(
            // SAFETY: the fragment reads only users.id, which is in the query.
            sql`${state.users.id} IN (${sql.join(ids, sql`, `)})`.mapWith(
              SqlBoolean,
            ) as Predicate<"users">,
          )
          .orderBy(state.users.id);
        expect(rows.map((row) => row.name)).toEqual(["Bob", "Dee"]);
        const pair = yield* db
          .select({
            v: sql`${sql.join([state.users.name, "!"], " || ")}`.mapWith(Schema.String),
          })
          .from(state.users)
          .where(eq(state.users.id, 3))
          .one();
        expect(pair).toEqual({ v: "Cy!" });
      }),
    );

    seeded("sql.empty() adds nothing", (db, state) =>
      Effect.gen(function* () {
        const filter = (adminsOnly: boolean) =>
          sql`${state.users.id} > 0${adminsOnly ? sql` AND ${state.users.isAdmin}` : sql.empty()}`.mapWith(
            SqlBoolean,
          );
        const all = yield* db.select().from(state.users).where(filter(false));
        expect(all).toHaveLength(4);
        const admins = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(filter(true));
        expect(admins.map((admin) => admin.name)).toEqual(["Ada"]);
      }),
    );
  });

  describe("ordering and pagination", () => {
    seeded("orderBy asc / desc over several columns", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: state.posts.authorId, views: state.posts.views })
          .from(state.posts)
          .orderBy(asc(state.posts.authorId), desc(state.posts.views));
        expect(rows).toEqual([
          { author: 1, views: 100 },
          { author: 1, views: 30 },
          { author: 1, views: 10 },
          { author: 2, views: 0 },
          { author: 3, views: 50 },
        ]);
      }),
    );

    seeded("orderBy called twice appends", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ id: state.posts.id })
          .from(state.posts)
          .orderBy(desc(state.posts.status))
          .orderBy(state.posts.id);
        expect(rows.map((row) => row.id)).toEqual([1, 3, 5, 2, 4]);
      }),
    );

    seeded("orderBy an expression", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(desc(sql`length(${state.users.email})`), state.users.id);
        expect(rows.map((row) => row.name)).toEqual(["Ada", "Bob", "Dee", "Cy"]);
      }),
    );

    seeded("limit, offset, and offset without limit", (db, state) => {
      const page = (options: { readonly limit?: number; readonly offset?: number }) => {
        let selectQuery = db
          .select({ id: state.posts.id })
          .from(state.posts)
          .orderBy(state.posts.id);
        if (options.limit !== undefined) selectQuery = selectQuery.limit(options.limit);
        if (options.offset !== undefined) selectQuery = selectQuery.offset(options.offset);
        return Effect.map(selectQuery, (rows) => rows.map((row) => row.id));
      };
      return Effect.gen(function* () {
        expect(yield* page({ limit: 2 })).toEqual([1, 2]);
        expect(yield* page({ limit: 2, offset: 2 })).toEqual([3, 4]);
        expect(yield* page({ limit: 2, offset: 4 })).toEqual([5]);
        expect(yield* page({ limit: 2, offset: 10 })).toEqual([]);
        expect(yield* page({ offset: 3 })).toEqual([4, 5]);
        expect(yield* page({ limit: 0 })).toEqual([]);
      });
    });

    seeded("first() is an Option, one() fails with NoSuchElementError", (db, state) =>
      Effect.gen(function* () {
        const selectQuery = db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(desc(state.users.id));
        expect(yield* selectQuery.first()).toEqual(Option.some({ name: "Dee" }));
        expect(yield* selectQuery.one()).toEqual({ name: "Dee" });
        const none = selectQuery.where(eq(state.users.id, 999));
        expect(yield* none.first()).toEqual(Option.none());
        const err = yield* failure(none.one());
        expect(err._tag).toBe("NoSuchElementError");
      }),
    );

    seeded("a query is a value: running it twice reads twice", (db, state) =>
      Effect.gen(function* () {
        const selectQuery = db
          .select({ name: state.users.name })
          .from(state.users)
          .orderBy(state.users.id);
        const before = yield* selectQuery;
        yield* db.insert(state.users).values({ name: "Eve", email: "eve@x" });
        const after = yield* selectQuery;
        expect(before).toHaveLength(4);
        expect(after).toHaveLength(5);
      }),
    );

    seeded("builders are immutable", (db, state) =>
      Effect.gen(function* () {
        const base = db.select({ id: state.users.id }).from(state.users);
        const filtered = base.where(eq(state.users.id, 1));
        const limited = base.limit(1);
        expect(yield* base).toHaveLength(4);
        expect(yield* filtered).toHaveLength(1);
        expect(yield* limited).toHaveLength(1);
        expect(yield* base).toHaveLength(4);
      }),
    );
  });
};
