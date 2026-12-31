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
const key = (result: { title: Option.Option<string>; reviewer: Option.Option<string> }) =>
  `${Option.getOrElse(result.title, () => "~")}/${Option.getOrElse(result.reviewer, () => "~")}`;

export const joins = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("joins", () => {
    seeded("innerJoin with a partial selection", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title, author: state.users.name })
          .from(state.posts)
          .innerJoin(state.users, eq(state.posts.authorId, state.users.id))
          .orderBy(state.posts.id);
        expect(rows).toEqual([
          { title: "Effect", author: "Ada" },
          { title: "Drizzle", author: "Ada" },
          { title: "Hello world", author: "Bob" },
          { title: "Prisma", author: "Cy" },
          { title: "SQL", author: "Ada" },
        ]);
      }),
    );

    seeded("innerJoin without a selection nests whole rows by table name", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(state.comments)
          .innerJoin(state.users, eq(state.comments.authorId, state.users.id))
          .orderBy(state.comments.id);
        expect(rows).toHaveLength(3);
        expect(Array.getUnsafe(rows, 0).comments).toMatchObject({ body: "Nice", postId: 1 });
        expect(Array.getUnsafe(rows, 0).users).toMatchObject({
          name: "Bob",
          email: "bob@example.com",
        });
      }),
    );

    seeded("innerJoin drops rows without a match", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .innerJoin(state.comments, eq(state.comments.authorId, state.users.id))
          .orderBy(state.users.id);
        // Dee wrote no comments.
        expect(rows.map((row) => row.name)).toEqual(["Ada", "Bob", "Cy"]);
      }),
    );

    seeded("leftJoin keeps unmatched rows, with nulls", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name, title: state.posts.title })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .orderBy(state.users.id, state.posts.id);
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

    seeded("nested selections come back as nested objects", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            id: state.users.id,
            author: { name: state.users.name, post: { title: state.posts.title } },
          })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .where(eq(state.users.name, "Dee"))
          .orderBy(state.users.id);
        expect(rows).toEqual([{ id: 4, author: { name: "Dee", post: { title: Option.none() } } }]);
        const one = yield* db
          .select({ author: { name: state.users.name }, title: state.posts.title })
          .from(state.posts)
          .innerJoin(state.users, eq(state.posts.authorId, state.users.id))
          .where(eq(state.posts.title, "Prisma"));
        expect(one).toEqual([{ author: { name: "Cy" }, title: "Prisma" }]);
      }),
    );

    seeded("a left-joined table selected whole is null when unmatched", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ user: state.users, post: state.posts })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .where(eq(state.users.name, "Dee"));
        expect(rows).toHaveLength(1);
        expect(Array.getUnsafe(rows, 0).user.name).toBe("Dee");
        expect(Array.getUnsafe(rows, 0).post).toEqual(Option.none());
      }),
    );

    seeded("a left-joined row whose nullable columns are all null is still a row", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name, post: state.posts })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .where(eq(state.posts.title, "Drizzle"));
        expect(yield* Effect.fromOption(Array.getUnsafe(rows, 0).post)).toMatchObject({
          title: "Drizzle",
          rating: Option.none(),
        });
      }),
    );

    seeded(
      "rightJoin keeps every row of the joined table, the earlier ones nullable",
      (db, state) =>
        Effect.gen(function* () {
          const rows = yield* db
            .select({ body: state.comments.body, name: state.users.name })
            .from(state.comments)
            .rightJoin(state.users, eq(state.comments.authorId, state.users.id))
            .orderBy(state.users.id, state.comments.id);
          expect(rows).toEqual([
            { body: Option.some("Welcome"), name: "Ada" },
            { body: Option.some("Nice"), name: "Bob" },
            { body: Option.some("+1"), name: "Cy" },
            { body: Option.none(), name: "Dee" },
          ]);
          // Whole rows: the tables before a RIGHT JOIN are null when unmatched.
          const [dee] = yield* db
            .select()
            .from(state.posts)
            .innerJoin(state.comments, eq(state.comments.postId, state.posts.id))
            .rightJoin(state.users, eq(state.comments.authorId, state.users.id))
            .where(eq(state.users.name, "Dee"));
          expect(dee).toMatchObject({
            posts: Option.none(),
            comments: Option.none(),
            users: { name: "Dee" },
          });
        }),
    );

    seeded("fullJoin keeps unmatched rows of both sides", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: state.posts.title, reviewer: state.users.name })
          .from(state.posts)
          .fullJoin(state.users, eq(state.posts.reviewerId, state.users.id));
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
        const [node] = yield* db
          .select({ n: count() })
          .from(state.posts)
          .fullJoin(state.users, eq(state.posts.reviewerId, state.users.id));
        expect(node).toEqual({ n: 8 });
      }),
    );

    seeded("leftJoin then filter for missing rows (anti-join)", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .where(isNull(state.posts.id));
        expect(rows).toEqual([{ name: "Dee" }]);
      }),
    );

    seeded("self join through Table.alias", (db, state) =>
      Effect.gen(function* () {
        const reviewer = Table.alias(state.users, "reviewer");
        const rows = yield* db
          .select({ title: state.posts.title, author: state.users.name, reviewer: reviewer.name })
          .from(state.posts)
          .innerJoin(state.users, eq(state.posts.authorId, state.users.id))
          .leftJoin(reviewer, eq(state.posts.reviewerId, reviewer.id))
          .orderBy(state.posts.id);
        expect(rows.map((row) => [row.title, row.author, Option.getOrNull(row.reviewer)])).toEqual([
          ["Effect", "Ada", null],
          ["Drizzle", "Ada", "Bob"],
          ["Hello world", "Bob", null],
          ["Prisma", "Cy", null],
          ["SQL", "Ada", null],
        ]);
      }),
    );

    seeded("an alias can be the FROM table", (db, state) =>
      Effect.gen(function* () {
        const aliasResult = Table.alias(state.users, "u");
        const rows = yield* db
          .select({ name: aliasResult.name })
          .from(aliasResult)
          .where(gt(aliasResult.age, 30))
          .orderBy(desc(aliasResult.age));
        expect(rows.map((row) => row.name)).toEqual(["Dee", "Ada"]);
      }),
    );

    seeded("three tables: comments, their posts and their authors", (db, state) =>
      Effect.gen(function* () {
        const postAuthor = Table.alias(state.users, "post_author");
        const rows = yield* db
          .select({
            body: state.comments.body,
            commenter: state.users.name,
            post: state.posts.title,
            postAuthor: postAuthor.name,
          })
          .from(state.comments)
          .innerJoin(state.users, eq(state.comments.authorId, state.users.id))
          .innerJoin(state.posts, eq(state.comments.postId, state.posts.id))
          .innerJoin(postAuthor, eq(state.posts.authorId, postAuthor.id))
          .orderBy(state.comments.id);
        expect(rows).toEqual([
          { body: "Nice", commenter: "Bob", post: "Effect", postAuthor: "Ada" },
          { body: "+1", commenter: "Cy", post: "Effect", postAuthor: "Ada" },
          { body: "Welcome", commenter: "Ada", post: "Hello world", postAuthor: "Bob" },
        ]);
      }),
    );

    seeded("join conditions with several predicates", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name, title: state.posts.title })
          .from(state.users)
          .leftJoin(
            state.posts,
            and(eq(state.posts.authorId, state.users.id), eq(state.posts.status, "published")),
          )
          .orderBy(state.users.id, state.posts.id);
        expect(rows).toEqual([
          { name: "Ada", title: Option.some("Effect") },
          { name: "Ada", title: Option.some("SQL") },
          { name: "Bob", title: Option.some("Hello world") },
          { name: "Cy", title: Option.none() },
          { name: "Dee", title: Option.none() },
        ]);
      }),
    );

    seeded("aggregates over a left join (count of the nullable side)", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name, posts: count(state.posts.id) })
          .from(state.users)
          .leftJoin(state.posts, eq(state.posts.authorId, state.users.id))
          .groupBy(state.users.id, state.users.name)
          .orderBy(asc(state.users.id));
        expect(rows).toEqual([
          { name: "Ada", posts: 3 },
          { name: "Bob", posts: 1 },
          { name: "Cy", posts: 1 },
          { name: "Dee", posts: 0 },
        ]);
      }),
    );

    seeded("ambiguous column names across tables decode into the right keys", (db, state) =>
      Effect.gen(function* () {
        // Both tables have id, author_id and created_at columns.
        const rows = yield* db
          .select({ commentId: state.comments.id, postId: state.posts.id, userId: state.users.id })
          .from(state.comments)
          .innerJoin(state.posts, eq(state.comments.postId, state.posts.id))
          .innerJoin(state.users, eq(state.comments.authorId, state.users.id))
          .orderBy(state.comments.id);
        expect(rows).toEqual([
          { commentId: 1, postId: 1, userId: 2 },
          { commentId: 2, postId: 1, userId: 3 },
          { commentId: 3, postId: 3, userId: 1 },
        ]);
      }),
    );

    seeded("JOIN ... USING and NATURAL JOIN", (db, state) =>
      Effect.gen(function* () {
        // posts.author_id and comments.author_id: each post with the
        // comments its author wrote.
        const firstSelectQuery = db
          .select({ title: state.posts.title, body: state.comments.body })
          .from(state.posts)
          .innerJoin(state.comments, using("authorId"))
          .orderBy(asc(state.posts.title));
        expect(firstSelectQuery.toSQL().sql).toContain(`INNER JOIN "comments" USING ("author_id")`);
        expect(yield* firstSelectQuery).toEqual([
          { title: "Drizzle", body: "Welcome" },
          { title: "Effect", body: "Welcome" },
          { title: "Hello world", body: "Nice" },
          { title: "Prisma", body: "+1" },
          { title: "SQL", body: "Welcome" },
        ]);
        // NATURAL: every shared name (here, only authorId).
        const mine = db
          .select({ authorId: state.posts.authorId, title: state.posts.title })
          .from(state.posts)
          .as("mine");
        const said = db
          .select({ authorId: state.comments.authorId, body: state.comments.body })
          .from(state.comments)
          .where(eq(state.comments.body, "Nice"))
          .as("said");
        const secondSelectQuery = db.select({ title: mine.title, body: said.body }).from(mine);
        const naturalJoin = secondSelectQuery.leftJoin(said, natural()).orderBy(asc(mine.title));
        expect(naturalJoin.toSQL().sql).toContain(`NATURAL LEFT JOIN (`);
        const rows = yield* naturalJoin;
        expect(rows.find((row) => row.title === "Hello world")).toEqual({
          title: "Hello world",
          body: Option.some("Nice"),
        });
        expect(rows.filter((row) => Option.isNone(row.body))).toHaveLength(4);
        // A key the tables before don't have: checked when compiled (the
        // type checks only the joined table's keys).
        expect(() =>
          db.select().from(state.posts).innerJoin(state.comments, using("postId")).toSQL(),
        ).toThrow(`no table before comments has a column postId`);
      }),
    );
  });
};
