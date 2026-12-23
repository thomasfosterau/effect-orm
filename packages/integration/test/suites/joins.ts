/**
 * Joins: inner, left, right and full (nullable sides), self joins through aliases, several
 * joins, filters and ordering over joined tables.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNull,
  natural,
  Table,
  using,
} from "@thomasfosterau/effect-orm";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

// NULLs sort differently on each database: sort here.
const key = (r: { title: Option.Option<string>; reviewer: Option.Option<string> }) =>
  `${Option.getOrElse(r.title, () => "~")}/${Option.getOrElse(r.reviewer, () => "~")}`;

export const joins = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("joins", () => {
    seeded("innerJoin with a partial selection", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title, author: s.users.name })
          .from(s.posts)
          .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
          .orderBy(s.posts.id);
        expect(rows).toEqual([
          { title: "Effect", author: "Ada" },
          { title: "Drizzle", author: "Ada" },
          { title: "Hello world", author: "Bob" },
          { title: "Prisma", author: "Cy" },
          { title: "SQL", author: "Ada" },
        ]);
      }),
    );

    seeded("innerJoin without a selection nests whole rows by table name", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(s.comments)
          .innerJoin(s.users, eq(s.comments.authorId, s.users.id))
          .orderBy(s.comments.id);
        expect(rows).toHaveLength(3);
        expect(Array.getUnsafe(rows, 0).comments).toMatchObject({ body: "Nice", postId: 1 });
        expect(Array.getUnsafe(rows, 0).users).toMatchObject({
          name: "Bob",
          email: "bob@example.com",
        });
      }),
    );

    seeded("innerJoin drops rows without a match", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .innerJoin(s.comments, eq(s.comments.authorId, s.users.id))
          .orderBy(s.users.id);
        // Dee wrote no comments.
        expect(rows.map((r) => r.name)).toEqual(["Ada", "Bob", "Cy"]);
      }),
    );

    seeded("leftJoin keeps unmatched rows, with nulls", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name, title: s.posts.title })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .orderBy(s.users.id, s.posts.id);
        expect(rows).toEqual([
          { name: "Ada", title: Option.some("Effect") },
          { name: "Ada", title: Option.some("Drizzle") },
          { name: "Ada", title: Option.some("SQL") },
          { name: "Bob", title: Option.some("Hello world") },
          { name: "Cy", title: Option.some("Prisma") },
          { name: "Dee", title: Option.none() },
        ]);
      }),
    );

    seeded("nested selections come back as nested objects", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            id: s.users.id,
            author: { name: s.users.name, post: { title: s.posts.title } },
          })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .where(eq(s.users.name, "Dee"))
          .orderBy(s.users.id);
        expect(rows).toEqual([{ id: 4, author: { name: "Dee", post: { title: Option.none() } } }]);
        const one = yield* db
          .select({ author: { name: s.users.name }, title: s.posts.title })
          .from(s.posts)
          .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
          .where(eq(s.posts.title, "Prisma"));
        expect(one).toEqual([{ author: { name: "Cy" }, title: "Prisma" }]);
      }),
    );

    seeded("a left-joined table selected whole is null when unmatched", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ user: s.users, post: s.posts })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .where(eq(s.users.name, "Dee"));
        expect(rows).toHaveLength(1);
        expect(Array.getUnsafe(rows, 0).user.name).toBe("Dee");
        expect(Array.getUnsafe(rows, 0).post).toEqual(Option.none());
      }),
    );

    seeded("a left-joined row whose nullable columns are all null is still a row", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name, post: s.posts })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .where(eq(s.posts.title, "Drizzle"));
        expect(yield* Effect.fromOption(Array.getUnsafe(rows, 0).post)).toMatchObject({
          title: "Drizzle",
          rating: Option.none(),
        });
      }),
    );

    seeded("rightJoin keeps every row of the joined table, the earlier ones nullable", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ body: s.comments.body, name: s.users.name })
          .from(s.comments)
          .rightJoin(s.users, eq(s.comments.authorId, s.users.id))
          .orderBy(s.users.id, s.comments.id);
        expect(rows).toEqual([
          { body: Option.some("Welcome"), name: "Ada" },
          { body: Option.some("Nice"), name: "Bob" },
          { body: Option.some("+1"), name: "Cy" },
          { body: Option.none(), name: "Dee" },
        ]);
        // Whole rows: the tables before a RIGHT JOIN are null when unmatched.
        const [dee] = yield* db
          .select()
          .from(s.posts)
          .innerJoin(s.comments, eq(s.comments.postId, s.posts.id))
          .rightJoin(s.users, eq(s.comments.authorId, s.users.id))
          .where(eq(s.users.name, "Dee"));
        expect(dee).toMatchObject({
          posts: Option.none(),
          comments: Option.none(),
          users: { name: "Dee" },
        });
      }),
    );

    seeded("fullJoin keeps unmatched rows of both sides", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: s.posts.title, reviewer: s.users.name })
          .from(s.posts)
          .fullJoin(s.users, eq(s.posts.reviewerId, s.users.id));
        expect(Array.sort(rows, Order.mapInput(Order.String, key))).toEqual([
          { title: Option.some("Drizzle"), reviewer: Option.some("Bob") },
          { title: Option.some("Effect"), reviewer: Option.none() },
          { title: Option.some("Hello world"), reviewer: Option.none() },
          { title: Option.some("Prisma"), reviewer: Option.none() },
          { title: Option.some("SQL"), reviewer: Option.none() },
          { title: Option.none(), reviewer: Option.some("Ada") },
          { title: Option.none(), reviewer: Option.some("Cy") },
          { title: Option.none(), reviewer: Option.some("Dee") },
        ]);
        const [n] = yield* db
          .select({ n: count() })
          .from(s.posts)
          .fullJoin(s.users, eq(s.posts.reviewerId, s.users.id));
        expect(n).toEqual({ n: 8 });
      }),
    );

    seeded("leftJoin then filter for missing rows (anti-join)", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .where(isNull(s.posts.id));
        expect(rows).toEqual([{ name: "Dee" }]);
      }),
    );

    seeded("self join through Table.alias", (db, s) =>
      Effect.gen(function* () {
        const reviewer = Table.alias(s.users, "reviewer");
        const rows = yield* db
          .select({ title: s.posts.title, author: s.users.name, reviewer: reviewer.name })
          .from(s.posts)
          .innerJoin(s.users, eq(s.posts.authorId, s.users.id))
          .leftJoin(reviewer, eq(s.posts.reviewerId, reviewer.id))
          .orderBy(s.posts.id);
        expect(rows.map((r) => [r.title, r.author, Option.getOrNull(r.reviewer)])).toEqual([
          ["Effect", "Ada", null],
          ["Drizzle", "Ada", "Bob"],
          ["Hello world", "Bob", null],
          ["Prisma", "Cy", null],
          ["SQL", "Ada", null],
        ]);
      }),
    );

    seeded("an alias can be the FROM table", (db, s) =>
      Effect.gen(function* () {
        const u = Table.alias(s.users, "u");
        const rows = yield* db
          .select({ name: u.name })
          .from(u)
          .where(gt(u.age, 30))
          .orderBy(desc(u.age));
        expect(rows.map((r) => r.name)).toEqual(["Dee", "Ada"]);
      }),
    );

    seeded("three tables: comments, their posts and their authors", (db, s) =>
      Effect.gen(function* () {
        const postAuthor = Table.alias(s.users, "post_author");
        const rows = yield* db
          .select({
            body: s.comments.body,
            commenter: s.users.name,
            post: s.posts.title,
            postAuthor: postAuthor.name,
          })
          .from(s.comments)
          .innerJoin(s.users, eq(s.comments.authorId, s.users.id))
          .innerJoin(s.posts, eq(s.comments.postId, s.posts.id))
          .innerJoin(postAuthor, eq(s.posts.authorId, postAuthor.id))
          .orderBy(s.comments.id);
        expect(rows).toEqual([
          { body: "Nice", commenter: "Bob", post: "Effect", postAuthor: "Ada" },
          { body: "+1", commenter: "Cy", post: "Effect", postAuthor: "Ada" },
          { body: "Welcome", commenter: "Ada", post: "Hello world", postAuthor: "Bob" },
        ]);
      }),
    );

    seeded("join conditions with several predicates", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name, title: s.posts.title })
          .from(s.users)
          .leftJoin(s.posts, and(eq(s.posts.authorId, s.users.id), eq(s.posts.status, "published")))
          .orderBy(s.users.id, s.posts.id);
        expect(rows).toEqual([
          { name: "Ada", title: Option.some("Effect") },
          { name: "Ada", title: Option.some("SQL") },
          { name: "Bob", title: Option.some("Hello world") },
          { name: "Cy", title: Option.none() },
          { name: "Dee", title: Option.none() },
        ]);
      }),
    );

    seeded("aggregates over a left join (count of the nullable side)", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name, posts: count(s.posts.id) })
          .from(s.users)
          .leftJoin(s.posts, eq(s.posts.authorId, s.users.id))
          .groupBy(s.users.id, s.users.name)
          .orderBy(asc(s.users.id));
        expect(rows).toEqual([
          { name: "Ada", posts: 3 },
          { name: "Bob", posts: 1 },
          { name: "Cy", posts: 1 },
          { name: "Dee", posts: 0 },
        ]);
      }),
    );

    seeded("ambiguous column names across tables decode into the right keys", (db, s) =>
      Effect.gen(function* () {
        // Both tables have id, author_id and created_at columns.
        const rows = yield* db
          .select({ commentId: s.comments.id, postId: s.posts.id, userId: s.users.id })
          .from(s.comments)
          .innerJoin(s.posts, eq(s.comments.postId, s.posts.id))
          .innerJoin(s.users, eq(s.comments.authorId, s.users.id))
          .orderBy(s.comments.id);
        expect(rows).toEqual([
          { commentId: 1, postId: 1, userId: 2 },
          { commentId: 2, postId: 1, userId: 3 },
          { commentId: 3, postId: 3, userId: 1 },
        ]);
      }),
    );

    seeded("JOIN ... USING and NATURAL JOIN", (db, s) =>
      Effect.gen(function* () {
        // posts.author_id and comments.author_id: each post with the
        // comments its author wrote.
        const q = db
          .select({ title: s.posts.title, body: s.comments.body })
          .from(s.posts)
          .innerJoin(s.comments, using("authorId"))
          .orderBy(asc(s.posts.title));
        expect(q.toSQL().sql).toContain(`INNER JOIN "comments" USING ("author_id")`);
        expect(yield* q).toEqual([
          { title: "Drizzle", body: "Welcome" },
          { title: "Effect", body: "Welcome" },
          { title: "Hello world", body: "Nice" },
          { title: "Prisma", body: "+1" },
          { title: "SQL", body: "Welcome" },
        ]);
        // NATURAL: every shared name (here, only authorId).
        const mine = db
          .select({ authorId: s.posts.authorId, title: s.posts.title })
          .from(s.posts)
          .as("mine");
        const said = db
          .select({ authorId: s.comments.authorId, body: s.comments.body })
          .from(s.comments)
          .where(eq(s.comments.body, "Nice"))
          .as("said");
        const n = db.select({ title: mine.title, body: said.body }).from(mine);
        const naturalJoin = n.leftJoin(said, natural()).orderBy(asc(mine.title));
        expect(naturalJoin.toSQL().sql).toContain(`NATURAL LEFT JOIN (`);
        const rows = yield* naturalJoin;
        expect(rows.find((r) => r.title === "Hello world")).toEqual({
          title: "Hello world",
          body: Option.some("Nice"),
        });
        expect(rows.filter((r) => Option.isNone(r.body))).toHaveLength(4);
        // A key the tables before don't have: checked when compiled (the
        // type checks only the joined table's keys).
        expect(() =>
          db.select().from(s.posts).innerJoin(s.comments, using("postId")).toSQL(),
        ).toThrow(`no table before comments has a column postId`);
      }),
    );
  });
};
