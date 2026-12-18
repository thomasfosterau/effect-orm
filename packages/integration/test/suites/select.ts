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

const names = (rows: ReadonlyArray<{ readonly name: string }>) => rows.map((r) => r.name);

export const select = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("selections", () => {
    seeded("select() returns whole decoded rows", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db.select().from(s.posts).orderBy(s.posts.id);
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

    seeded("select({...}) returns exactly the requested fields, under any key", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ who: s.users.name, admin: s.users.isAdmin })
          .from(s.users)
          .orderBy(s.users.id)
          .limit(2);
        expect(rows).toEqual([
          { who: "Ada", admin: true },
          { who: "Bob", admin: false },
        ]);
      }),
    );

    seeded("the same column can be selected twice", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ a: s.users.name, b: s.users.name })
          .from(s.users)
          .where(eq(s.users.id, 1))
          .one();
        expect(row).toEqual({ a: "Ada", b: "Ada" });
      }),
    );

    seeded("a whole table can be nested in a selection", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ user: s.users, n: sql`1`.as(SqlInt) })
          .from(s.users)
          .where(eq(s.users.id, 2))
          .one();
        expect(row.n).toBe(1);
        expect(row.user).toMatchObject({ id: 2, name: "Bob", bio: Option.none() });
      }),
    );

    seeded("raw sql expressions with a schema, and bound parameters", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: s.users.name,
            len: sql`length(${s.users.name})`.as(SqlInt),
            greeting: sql`${"hi, "} || ${s.users.name}`.as(Schema.String),
          })
          .from(s.users)
          .orderBy(s.users.id)
          .limit(2);
        expect(rows).toEqual([
          { name: "Ada", len: 3, greeting: "hi, Ada" },
          { name: "Bob", len: 3, greeting: "hi, Bob" },
        ]);
      }),
    );

    seeded("selectDistinct removes duplicate rows", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .selectDistinct({ status: s.posts.status })
          .from(s.posts)
          .orderBy(s.posts.status);
        expect(rows).toEqual([{ status: "draft" }, { status: "published" }]);
      }),
    );

    seeded("selectDistinct over several columns", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .selectDistinct({ author: s.posts.authorId, status: s.posts.status })
          .from(s.posts)
          .orderBy(s.posts.authorId, s.posts.status);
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
    seeded("comparison operators", (db, s) => {
      const q = (p: Predicate<"users">) =>
        db.select({ name: s.users.name }).from(s.users).where(p).orderBy(s.users.id);
      return Effect.gen(function* () {
        expect(names(yield* q(eq(s.users.age, 36)))).toEqual(["Ada"]);
        expect(names(yield* q(ne(s.users.age, 36)))).toEqual(["Bob", "Dee"]);
        expect(names(yield* q(gt(s.users.age, 36)))).toEqual(["Dee"]);
        expect(names(yield* q(gte(s.users.age, 36)))).toEqual(["Ada", "Dee"]);
        expect(names(yield* q(lt(s.users.age, 36)))).toEqual(["Bob"]);
        expect(names(yield* q(lte(s.users.age, 36)))).toEqual(["Ada", "Bob"]);
      });
    });

    seeded("comparisons between two columns", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ id: s.posts.id })
          .from(s.posts)
          .where(eq(s.posts.reviewerId, s.posts.authorId));
        expect(rows).toEqual([]);
        const more = yield* db
          .select({ id: s.posts.id })
          .from(s.posts)
          .where(gt(s.posts.views, s.posts.authorId))
          .orderBy(s.posts.id);
        expect(more.map((r) => r.id)).toEqual([1, 2, 4, 5]);
      }),
    );

    seeded("comparisons on strings, booleans and literals", (db, s) =>
      Effect.gen(function* () {
        const admins = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(eq(s.users.isAdmin, true));
        expect(names(admins)).toEqual(["Ada"]);
        const notAdmins = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(eq(s.users.isAdmin, false))
          .orderBy(s.users.id);
        expect(names(notAdmins)).toEqual(["Bob", "Cy", "Dee"]);
        const published = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(eq(s.posts.status, "published"))
          .orderBy(s.posts.id);
        expect(published.map((p) => p.title)).toEqual(["Effect", "Hello world", "SQL"]);
        const after = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(gt(s.users.name, "Bob"))
          .orderBy(s.users.id);
        expect(names(after)).toEqual(["Cy", "Dee"]);
      }),
    );

    seeded("like matches % and _ wildcards", (db, s) => {
      const q = (pattern: string) =>
        db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(like(s.posts.title, pattern))
          .orderBy(s.posts.id);
      return Effect.gen(function* () {
        expect((yield* q("%o%")).map((r) => r.title)).toEqual(["Hello world"]);
        expect((yield* q("_QL")).map((r) => r.title)).toEqual(["SQL"]);
        expect((yield* q("P%")).map((r) => r.title)).toEqual(["Prisma"]);
        expect((yield* q("Nope%")).map((r) => r.title)).toEqual([]);
      });
    });

    seeded("inArray, including an empty list (matches nothing)", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(inArray(s.users.id, [1, 3, 99]))
          .orderBy(s.users.id);
        expect(names(rows)).toEqual(["Ada", "Cy"]);
        const none = yield* db.select().from(s.users).where(inArray(s.users.id, []));
        expect(none).toEqual([]);
        const strs = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(inArray(s.users.email, ["bob@example.com", "dee@example.com"]))
          .orderBy(s.users.id);
        expect(names(strs)).toEqual(["Bob", "Dee"]);
      }),
    );

    seeded("ilike ignores case; notLike and notIlike negate", (db, s) =>
      Effect.gen(function* () {
        const titles = (p: Predicate<"posts">) =>
          db
            .select({ title: s.posts.title })
            .from(s.posts)
            .where(p)
            .orderBy(s.posts.id)
            .pipe(Effect.map((rows) => rows.map((r) => r.title)));
        expect(yield* titles(ilike(s.posts.title, "%WORLD"))).toEqual(["Hello world"]);
        expect(yield* titles(ilike(s.posts.title, "sql"))).toEqual(["SQL"]);
        expect(yield* titles(notIlike(s.posts.title, "%r%"))).toEqual(["Effect", "SQL"]);
        expect(yield* titles(notLike(s.posts.title, "%e%"))).toEqual(["Prisma", "SQL"]);
      }),
    );

    seeded("notInArray, including an empty list (matches everything)", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(notInArray(s.users.id, [1, 3]))
          .orderBy(s.users.id);
        expect(names(rows)).toEqual(["Bob", "Dee"]);
        const all = yield* db.select().from(s.users).where(notInArray(s.users.id, []));
        expect(all).toHaveLength(4);
      }),
    );

    seeded("notBetween excludes both bounds", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: s.posts.views })
          .from(s.posts)
          .where(notBetween(s.posts.views, 10, 50))
          .orderBy(s.posts.views);
        expect(rows.map((r) => r.views)).toEqual([0, 100]);
      }),
    );

    seeded("between is inclusive", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ views: s.posts.views })
          .from(s.posts)
          .where(between(s.posts.views, 10, 50))
          .orderBy(s.posts.views);
        expect(rows.map((r) => r.views)).toEqual([10, 30, 50]);
      }),
    );

    seeded("isNull / isNotNull", (db, s) =>
      Effect.gen(function* () {
        const noAge = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(isNull(s.users.age));
        expect(names(noAge)).toEqual(["Cy"]);
        const withBio = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(isNotNull(s.users.bio))
          .orderBy(s.users.id);
        expect(names(withBio)).toEqual(["Ada", "Cy"]);
      }),
    );

    seeded("comparisons with NULL columns never match (SQL three-valued logic)", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(ne(s.users.age, 36))
          .orderBy(s.users.id);
        // Cy's age is NULL, so `age <> 36` is unknown and Cy is not returned.
        expect(names(rows)).toEqual(["Bob", "Dee"]);
        const notRows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(not(eq(s.users.age, 36)))
          .orderBy(s.users.id);
        expect(names(notRows)).toEqual(["Bob", "Dee"]);
      }),
    );

    seeded("and / or / not, nested", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(
            or(
              and(eq(s.posts.status, "published"), gt(s.posts.views, 50)),
              and(eq(s.posts.status, "draft"), not(eq(s.posts.authorId, 1))),
            ),
          )
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.title)).toEqual(["Effect", "Prisma"]);
      }),
    );

    seeded("and() of nothing matches everything; or() of nothing matches nothing", (db, s) =>
      Effect.gen(function* () {
        expect(yield* db.select({ id: s.users.id }).from(s.users).where(and())).toHaveLength(4);
        expect(yield* db.select({ id: s.users.id }).from(s.users).where(or())).toHaveLength(0);
      }),
    );

    seeded("and() / or() of one predicate", (db, s) =>
      Effect.gen(function* () {
        const a = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(and(eq(s.users.id, 2)));
        const o = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(or(eq(s.users.id, 2)));
        expect(names(a)).toEqual(["Bob"]);
        expect(names(o)).toEqual(["Bob"]);
      }),
    );

    seeded("several where() calls are combined with AND", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .where(eq(s.posts.authorId, 1))
          .where(or(eq(s.posts.status, "draft"), gt(s.posts.views, 50)))
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.title)).toEqual(["Effect", "Drizzle"]);
      }),
    );

    seeded("predicates as selected values decode to booleans", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            name: s.users.name,
            known: isNotNull(s.users.age),
            admin: eq(s.users.isAdmin, true),
          })
          .from(s.users)
          .orderBy(s.users.id);
        expect(rows).toEqual([
          { name: "Ada", known: true, admin: true },
          { name: "Bob", known: true, admin: false },
          { name: "Cy", known: false, admin: false },
          { name: "Dee", known: true, admin: false },
        ]);
      }),
    );

    seeded("a selected comparison over a NULL column is NULL, not a DecodeError", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name, old: gt(s.users.age, 30), known: isNotNull(s.users.age) })
          .from(s.users)
          .orderBy(s.users.id);
        expect(rows).toEqual([
          { name: "Ada", old: Option.some(true), known: true },
          { name: "Bob", old: Option.some(false), known: true },
          // `NULL > 30` is NULL: the predicate's type should allow it.
          { name: "Cy", old: Option.none(), known: false },
          { name: "Dee", old: Option.some(true), known: true },
        ]);
      }),
    );

    seeded("raw sql predicates with parameters", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(sql`lower(${s.users.name}) = ${"bob"}`.as(Schema.Boolean))
          .orderBy(s.users.id);
        expect(names(rows)).toEqual(["Bob"]);
      }),
    );

    seeded("parameters are never interpolated into SQL (injection)", (db, s) =>
      Effect.gen(function* () {
        const evil = "x' OR '1'='1";
        const rows = yield* db.select().from(s.users).where(eq(s.users.name, evil));
        expect(rows).toEqual([]);
        expect(
          yield* db
            .select()
            .from(s.users)
            .where(inArray(s.users.name, [evil, "'; DROP TABLE users; --"])),
        ).toEqual([]);
        expect(yield* db.select().from(s.users)).toHaveLength(4);
      }),
    );
  });

  describe("sql fragments", () => {
    seeded("sql.raw splices text, sql.identifier quotes a name, mapWith decodes", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            two: sql`${sql.raw("1 + 1")}`.mapWith(SqlInt),
            name: sql`${sql.identifier("users")}.${sql.identifier("name")}`.mapWith(Schema.String),
          })
          .from(s.users)
          .where(eq(s.users.id, 1))
          .one();
        expect(row).toEqual({ two: 2, name: "Ada" });
      }),
    );

    seeded("sql.join with a separator binds values and inlines expressions", (db, s) =>
      Effect.gen(function* () {
        const ids = [2, 4];
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(
            // SAFETY: the fragment reads only users.id, which is in the query.
            sql`${s.users.id} IN (${sql.join(ids, sql`, `)})`.mapWith(
              SqlBoolean,
            ) as Predicate<"users">,
          )
          .orderBy(s.users.id);
        expect(rows.map((r) => r.name)).toEqual(["Bob", "Dee"]);
        const pair = yield* db
          .select({
            v: sql`${sql.join([s.users.name, "!"], " || ")}`.mapWith(Schema.String),
          })
          .from(s.users)
          .where(eq(s.users.id, 3))
          .one();
        expect(pair).toEqual({ v: "Cy!" });
      }),
    );

    seeded("sql.empty() adds nothing", (db, s) =>
      Effect.gen(function* () {
        const filter = (adminsOnly: boolean) =>
          sql`${s.users.id} > 0${adminsOnly ? sql` AND ${s.users.isAdmin}` : sql.empty()}`.mapWith(
            SqlBoolean,
          );
        const all = yield* db.select().from(s.users).where(filter(false));
        expect(all).toHaveLength(4);
        const admins = yield* db.select({ name: s.users.name }).from(s.users).where(filter(true));
        expect(admins.map((r) => r.name)).toEqual(["Ada"]);
      }),
    );
  });

  describe("ordering and pagination", () => {
    seeded("orderBy asc / desc over several columns", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ author: s.posts.authorId, views: s.posts.views })
          .from(s.posts)
          .orderBy(asc(s.posts.authorId), desc(s.posts.views));
        expect(rows).toEqual([
          { author: 1, views: 100 },
          { author: 1, views: 30 },
          { author: 1, views: 10 },
          { author: 2, views: 0 },
          { author: 3, views: 50 },
        ]);
      }),
    );

    seeded("orderBy called twice appends", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ id: s.posts.id })
          .from(s.posts)
          .orderBy(desc(s.posts.status))
          .orderBy(s.posts.id);
        expect(rows.map((r) => r.id)).toEqual([1, 3, 5, 2, 4]);
      }),
    );

    seeded("orderBy an expression", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .orderBy(desc(sql`length(${s.users.email})`), s.users.id);
        expect(rows.map((r) => r.name)).toEqual(["Ada", "Bob", "Dee", "Cy"]);
      }),
    );

    seeded("limit, offset, and offset without limit", (db, s) => {
      const page = (options: { readonly limit?: number; readonly offset?: number }) => {
        let q = db.select({ id: s.posts.id }).from(s.posts).orderBy(s.posts.id);
        if (options.limit !== undefined) q = q.limit(options.limit);
        if (options.offset !== undefined) q = q.offset(options.offset);
        return Effect.map(q, (rows) => rows.map((r) => r.id));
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

    seeded("first() is an Option, one() fails with NoSuchElementError", (db, s) =>
      Effect.gen(function* () {
        const q = db.select({ name: s.users.name }).from(s.users).orderBy(desc(s.users.id));
        expect(yield* q.first()).toEqual(Option.some({ name: "Dee" }));
        expect(yield* q.one()).toEqual({ name: "Dee" });
        const none = q.where(eq(s.users.id, 999));
        expect(yield* none.first()).toEqual(Option.none());
        const err = yield* failure(none.one());
        expect(err._tag).toBe("NoSuchElementError");
      }),
    );

    seeded("a query is a value: running it twice reads twice", (db, s) =>
      Effect.gen(function* () {
        const q = db.select({ name: s.users.name }).from(s.users).orderBy(s.users.id);
        const before = yield* q;
        yield* db.insert(s.users).values({ name: "Eve", email: "eve@x" });
        const after = yield* q;
        expect(before).toHaveLength(4);
        expect(after).toHaveLength(5);
      }),
    );

    seeded("builders are immutable", (db, s) =>
      Effect.gen(function* () {
        const base = db.select({ id: s.users.id }).from(s.users);
        const filtered = base.where(eq(s.users.id, 1));
        const limited = base.limit(1);
        expect(yield* base).toHaveLength(4);
        expect(yield* filtered).toHaveLength(1);
        expect(yield* limited).toHaveLength(1);
        expect(yield* base).toHaveLength(4);
      }),
    );
  });
};
