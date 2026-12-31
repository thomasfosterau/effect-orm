/**
 * Relations read off foreign keys (`Relation`): loading them batched onto
 * rows (one query per relation and level), nesting, many-to-many over a
 * junction table, self-references, and join conditions.
 */
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import {
  asc,
  type Client,
  Database,
  desc,
  eq,
  Relation,
  Repository,
  Table,
} from "@thomasfosterau/effect-orm";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import type { AnyColumn } from "@thomasfosterau/effect-orm/Table";
import { type Env, type Harness, setup, test as registerTest } from "../harness.ts";
import { parametersPerStatement } from "./resolver.ts";

/** Run `effect`, counting the SELECT statements it sends. */
const countingSelects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = yield* Effect.tracer;
    let selects = 0;
    const tracer = Tracer.make({
      span(options) {
        if (/^SELECT\b/.test(options.name)) selects++;
        return base.span(options);
      },
      context: base.context,
    });
    const result = yield* Effect.withTracer(effect, tracer);

    return { result, selects };
  });

export const relations = (h: Harness) => {
  const columns = h.columns;
  // Type errors (checked by `vp check`; never run).
  const typeErrors = (db: Db) => {
    // @ts-expect-error not a foreign key
    Relation.one(posts.title);
    // A user's posts read users: a query without them can't run.
    const noUsers = db.select({ posts: Relation.json(Relation.many(posts.authorId)) }).from(posts);
    expectTypeOf<Effect.Services<typeof noUsers>>().toEqualTypeOf<TableNotInQuery<"users">>();
    // @ts-expect-error a post is not a user
    Relation.fetch(db, Relation.many(posts.authorId), { id: 1, title: "x" });
    // @ts-expect-error not a foreign key
    Relation.many(users.id);
    // @ts-expect-error a self-reference annotated with AnyColumn needs { to: emps }
    Relation.one(emps.managerId);
    // @ts-expect-error the two foreign keys are not on the same table
    Relation.through(postTags.postId, comments.authorId);
    db.select()
      .from(posts)
      // @ts-expect-error posts' rows can't take a relation from users
      .pipe(Relation.load(db, { posts: Relation.many(posts.authorId) }));
    const other = Table.make("other", {
      id: columns.integer().autoIncrement(),
      userId: columns.integer().references(() => users.id),
    });
    db.select()
      .from(users)
      // @ts-expect-error "other" is not part of the database
      .pipe(Relation.load(db, { others: Relation.many(other.userId) }));
  };

  const users = Table.make("users", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
  });
  const posts = Table.make("posts", {
    id: columns.integer().autoIncrement(),
    authorId: columns
      .integer()
      .named("author_id")
      .references(() => users.id),
    reviewerId: columns
      .integer()
      .named("reviewer_id")
      .nullable()
      .references(() => users.id),
    title: columns.text(),
    draft: columns.boolean().default(false),
    publishedAt: columns.timestamp().named("published_at").nullable(),
  });
  const comments = Table.make("comments", {
    id: columns.integer().autoIncrement(),
    postId: columns
      .integer()
      .named("post_id")
      .references(() => posts.id),
    authorId: columns
      .integer()
      .named("author_id")
      .references(() => users.id),
    body: columns.text(),
  });
  const tags = Table.make("tags", {
    id: columns.integer().autoIncrement(),
    label: columns.text(),
  });
  const postTags = Table.make("post_tags", {
    postId: columns
      .integer()
      .named("post_id")
      .references(() => posts.id),
    tagId: columns
      .integer()
      .named("tag_id")
      .references(() => tags.id),
  });
  const emps = Table.make("emps", {
    id: columns.integer().autoIncrement(),
    name: columns.text(),
    // A self-reference needs the annotation, which hides the table's type.
    managerId: columns
      .integer()
      .named("manager_id")
      .nullable()
      .references((): AnyColumn => emps.id),
  });
  const app = Database.make("app", { users, posts, comments, tags, postTags, emps });
  type Db = Client.Client<typeof app>;

  const published = DateTime.makeUnsafe("2026-12-01T10:20:30.123Z");
  const seed = (db: Db) =>
    Effect.gen(function* () {
      const [ada, bob, cy] = yield* db
        .insert(users)
        .values([{ name: "Ada" }, { name: "Bob" }, { name: "Cy" }])
        .returning();
      assert.isDefined(ada);
      assert.isDefined(bob);
      assert.isDefined(cy);
      const [effect, drizzle, hello] = yield* db
        .insert(posts)
        .values([
          { authorId: ada.id, title: "Effect", publishedAt: published },
          { authorId: ada.id, title: "Drizzle", reviewerId: bob.id },
          { authorId: bob.id, title: "Hello" },
        ])
        .returning();
      assert.isDefined(drizzle);
      assert.isDefined(effect);
      assert.isDefined(hello);
      yield* db.insert(comments).values([
        { postId: effect.id, authorId: bob.id, body: "Nice" },
        { postId: effect.id, authorId: cy.id, body: "+1" },
        { postId: hello.id, authorId: ada.id, body: "Welcome" },
      ]);
      const [ts, sql, orm] = yield* db
        .insert(tags)
        .values([{ label: "ts" }, { label: "sql" }, { label: "orm" }])
        .returning();
      assert.isDefined(orm);
      assert.isDefined(sql);
      assert.isDefined(ts);
      yield* db.insert(postTags).values([
        { postId: effect.id, tagId: ts.id },
        { postId: effect.id, tagId: orm.id },
        { postId: drizzle.id, tagId: sql.id },
        { postId: drizzle.id, tagId: orm.id },
        { postId: drizzle.id, tagId: ts.id },
      ]);

      return { ada: ada, bob: bob, cy: cy, effect: effect, drizzle: drizzle, hello: hello };
    });

  const seeded = <A, E>(
    name: string,
    transform: (
      db: Db,
      people: Effect.Success<ReturnType<typeof seed>>,
    ) => Effect.Effect<A, E, Env>,
  ) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        return yield* transform(db, yield* seed(db));
      }),
    );

  describe("relations", () => {
    seeded("one: each post's author, in one query", (db) =>
      Effect.gen(function* () {
        const { result, selects } = yield* countingSelects(
          db
            .select()
            .from(posts)
            .orderBy(asc(posts.id))
            .pipe(
              Relation.load(db, {
                author: Relation.one(posts.authorId),
                reviewer: Relation.one(posts.reviewerId),
              }),
            ),
        );
        expectTypeOf(Array.getUnsafe(result, 0).author).toEqualTypeOf<Table.Select<typeof users>>();
        expectTypeOf(Array.getUnsafe(result, 0).reviewer).toEqualTypeOf<
          Option.Option<Table.Select<typeof users>>
        >();
        expect(
          result.map((part) => [
            part.title,
            part.author.name,
            Option.getOrNull(Option.map(part.reviewer, (value) => value.name)),
          ]),
        ).toEqual([
          ["Effect", "Ada", null],
          ["Drizzle", "Ada", "Bob"],
          ["Hello", "Bob", null],
        ]);
        // posts, then one query per relation.
        expect(selects).toBe(3);
      }),
    );

    seeded("many: each user's posts, ordered, [] for none, in one query", (db) =>
      Effect.gen(function* () {
        const { result, selects } = yield* countingSelects(
          db
            .select()
            .from(users)
            .orderBy(asc(users.id))
            .pipe(
              Relation.load(db, {
                posts: Relation.many(posts.authorId, { orderBy: [desc(posts.id)] }),
              }),
            ),
        );
        expectTypeOf(Array.getUnsafe(result, 0).posts).toEqualTypeOf<
          ReadonlyArray<Table.Select<typeof posts>>
        >();
        expect(result.map((input) => [input.name, input.posts.map((post) => post.title)])).toEqual([
          ["Ada", ["Drizzle", "Effect"]],
          ["Bob", ["Hello"]],
          ["Cy", []],
        ]);
        expect(selects).toBe(2);
      }),
    );

    seeded("through: each post's tags over the junction table, in two queries", (db) =>
      Effect.gen(function* () {
        const { result, selects } = yield* countingSelects(
          db
            .select()
            .from(posts)
            .orderBy(asc(posts.id))
            .pipe(
              Relation.load(db, {
                tags: Relation.through(postTags.postId, postTags.tagId, {
                  orderBy: [asc(tags.label)],
                }),
              }),
            ),
        );
        expectTypeOf(Array.getUnsafe(result, 0).tags).toEqualTypeOf<
          ReadonlyArray<Table.Select<typeof tags>>
        >();
        expect(result.map((part) => [part.title, part.tags.map((tag) => tag.label)])).toEqual([
          ["Effect", ["orm", "ts"]],
          ["Drizzle", ["orm", "sql", "ts"]],
          ["Hello", []],
        ]);
        expect(selects).toBe(3);
      }),
    );

    seeded("through: links and linked rows each bind their keys as one parameter", (db) =>
      Effect.gen(function* () {
        const { result, parameters } = yield* parametersPerStatement(
          db
            .select()
            .from(posts)
            .orderBy(asc(posts.id))
            .pipe(
              Relation.load(db, {
                tags: Relation.through(postTags.postId, postTags.tagId, {
                  orderBy: [asc(tags.label)],
                }),
              }),
            ),
        );
        expect(result.map((part) => part.tags.length)).toEqual([2, 3, 0]);
        expect(parameters).toEqual([0, 1, 1]);
      }),
    );

    seeded("with: nested relations, one query per level", (db) =>
      Effect.gen(function* () {
        const { result, selects } = yield* countingSelects(
          db
            .select()
            .from(users)
            .orderBy(asc(users.id))
            .pipe(
              Relation.load(db, {
                posts: Relation.many(posts.authorId, { orderBy: [asc(posts.id)] }).with({
                  comments: Relation.many(comments.postId, { orderBy: [asc(comments.id)] }).with({
                    author: Relation.one(comments.authorId),
                  }),
                }),
              }),
            ),
        );
        const ada = Array.getUnsafe(result, 0);
        expectTypeOf(
          Array.getUnsafe(Array.getUnsafe(ada.posts, 0).comments, 0).author.name,
        ).toEqualTypeOf<string>();
        expect(
          ada.posts.map((post) => [
            post.title,
            post.comments.map((comment) => `${comment.author.name}: ${comment.body}`),
          ]),
        ).toEqual([
          ["Effect", ["Bob: Nice", "Cy: +1"]],
          ["Drizzle", []],
        ]);
        expect(
          Array.getUnsafe(result, 1)
            .posts.at(0)
            ?.comments.map((comment) => comment.author.name),
        ).toEqual(["Ada"]);
        // users, posts, comments, authors.
        expect(selects).toBe(4);
      }),
    );

    seeded("load onto a repository's row and Option", (db, { ada }) =>
      Effect.gen(function* () {
        const Users = Repository.make(db, users);
        const spec = { posts: Relation.many(posts.authorId, { orderBy: [asc(posts.id)] }) };
        const found = yield* Users.findById(ada.id).pipe(Relation.load(db, spec));
        expect(found.posts.map((post) => post.title)).toEqual(["Effect", "Drizzle"]);
        const some = yield* Users.findByIdOption(ada.id).pipe(Relation.load(db, spec));
        expectTypeOf((yield* Effect.fromOption(some)).posts).toEqualTypeOf<
          ReadonlyArray<Table.Select<typeof posts>>
        >();
        expect(Option.map(some, (input) => input.posts.length)).toEqual(Option.some(2));
        const none = yield* Users.findByIdOption(999).pipe(Relation.load(db, spec));
        expect(Option.isNone(none)).toBe(true);
      }),
    );

    seeded("fetch: one parent's related rows, without attaching them", (db, { ada, bob }) =>
      Effect.gen(function* () {
        const postsOf = Relation.many(posts.authorId, { orderBy: [asc(posts.id)] });
        const authorOf = Relation.one(posts.authorId);
        const adasPosts = yield* Relation.fetch(db, postsOf, ada);
        expectTypeOf(adasPosts).toEqualTypeOf<ReadonlyArray<Table.Select<typeof posts>>>();
        expect(adasPosts.map((adasPost) => adasPost.title)).toEqual(["Effect", "Drizzle"]);
        const author = yield* Relation.fetch(db, authorOf, Array.getUnsafe(adasPosts, 0));
        expectTypeOf(author).toEqualTypeOf<Table.Select<typeof users>>();
        expect(author.name).toBe("Ada");
        const reviewer = yield* Relation.fetch(
          db,
          Relation.one(posts.reviewerId),
          Array.getUnsafe(adasPosts, 0),
        );
        expect(reviewer).toEqual(Option.none());
        const both = yield* Relation.fetch(db, postsOf, [ada, bob]);
        expect(both.map((ps) => ps.length)).toEqual([2, 1]);
      }),
    );

    seeded("fetch: concurrent fetches of one relation share a query", (db, { ada, bob, cy }) =>
      Effect.gen(function* () {
        const postsOf = Relation.many(posts.authorId, { orderBy: [asc(posts.id)] });
        const { result, selects } = yield* countingSelects(
          Effect.forEach([ada, bob, cy], (input) => Relation.fetch(db, postsOf, input), {
            concurrency: "unbounded",
          }),
        );
        expect(result.map((ps) => ps.map((part) => part.title))).toEqual([
          ["Effect", "Drizzle"],
          ["Hello"],
          [],
        ]);
        expect(selects).toBe(1);
      }),
    );

    seeded("loads see the transaction's writes", (db, { cy }) =>
      Effect.gen(function* () {
        const result = yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(posts).values({ authorId: cy.id, title: "New" });
            return yield* db
              .select()
              .from(users)
              .where(eq(users.id, cy.id))
              .pipe(Relation.load(db, { posts: Relation.many(posts.authorId) }));
          }),
        );
        expect(Array.getUnsafe(result, 0).posts.map((post) => post.title)).toEqual(["New"]);
      }),
    );

    seeded("self-references: pass the table the annotation hides", (db) =>
      Effect.gen(function* () {
        const [boss] = yield* db.insert(emps).values({ name: "Boss" }).returning();
        assert.isDefined(boss);
        yield* db.insert(emps).values([
          { name: "Ann", managerId: boss.id },
          { name: "Ben", managerId: boss.id },
        ]);
        const rows = yield* db
          .select()
          .from(emps)
          .orderBy(asc(emps.id))
          .pipe(
            Relation.load(db, {
              manager: Relation.one(emps.managerId, { to: emps }),
              reports: Relation.many(emps.managerId, { from: emps, orderBy: [asc(emps.name)] }),
            }),
          );
        expectTypeOf(Array.getUnsafe(rows, 0).manager).toEqualTypeOf<
          Option.Option<Table.Select<typeof emps>>
        >();
        expect(
          rows.map((row) => [
            row.name,
            Option.getOrNull(Option.map(row.manager, (match) => match.name)),
            row.reports.map((report) => report.name),
          ]),
        ).toEqual([
          ["Boss", null, ["Ann", "Ben"]],
          ["Ann", "Boss", []],
          ["Ben", "Boss", []],
        ]);
      }),
    );

    seeded("json: nested relations in one query, decoded with the columns' schemas", (db) =>
      Effect.gen(function* () {
        const postsOf = Relation.many(posts.authorId, { orderBy: [asc(posts.id)] }).with({
          comments: Relation.many(comments.postId, { orderBy: [desc(comments.id)] }).with({
            author: Relation.one(comments.authorId),
          }),
          tags: Relation.through(postTags.postId, postTags.tagId, { orderBy: [asc(tags.label)] }),
          reviewer: Relation.one(posts.reviewerId),
        });
        const { result, selects } = yield* countingSelects(
          db
            .select({ id: users.id, name: users.name, posts: Relation.json(postsOf) })
            .from(users)
            .orderBy(asc(users.id)),
        );
        expect(selects).toBe(1);
        const ada = Array.getUnsafe(result, 0);
        expectTypeOf(
          Array.getUnsafe(Array.getUnsafe(ada.posts, 0).comments, 0).author.name,
        ).toEqualTypeOf<string>();
        expectTypeOf(Array.getUnsafe(ada.posts, 0).reviewer).toEqualTypeOf<
          Option.Option<Table.Select<typeof users>>
        >();
        expectTypeOf(Array.getUnsafe(ada.posts, 0).publishedAt).toEqualTypeOf<
          Option.Option<DateTime.Utc>
        >();
        expect(
          ada.posts.map((post) => [
            post.title,
            post.draft,
            Option.getOrNull(Option.map(post.publishedAt, DateTime.formatIso)),
            Option.getOrNull(Option.map(post.reviewer, (value) => value.name)),
            post.tags.map((tag) => tag.label),
            post.comments.map((comment) => `${comment.author.name}: ${comment.body}`),
          ]),
        ).toEqual([
          [
            "Effect",
            false,
            "2026-12-01T10:20:30.123Z",
            null,
            ["orm", "ts"],
            ["Cy: +1", "Bob: Nice"],
          ],
          ["Drizzle", false, null, "Bob", ["orm", "sql", "ts"], []],
        ]);
        expect(
          Array.getUnsafe(result, 1).posts.map((post) =>
            post.comments.map((comment) => comment.author.name),
          ),
        ).toEqual([["Ada"]]);
        expect(Array.getUnsafe(result, 2).posts).toEqual([]);
      }),
    );

    seeded("json: one and optional, beside a whole row", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            ...Table.getColumns(posts),
            author: Relation.json(Relation.one(posts.authorId)),
            reviewer: Relation.json(Relation.one(posts.reviewerId)),
          })
          .from(posts)
          .orderBy(asc(posts.id));
        expectTypeOf(Array.getUnsafe(rows, 0).author).toEqualTypeOf<Table.Select<typeof users>>();
        expectTypeOf(Array.getUnsafe(rows, 0).reviewer).toEqualTypeOf<
          Option.Option<Table.Select<typeof users>>
        >();
        expect(
          rows.map((row) => [
            row.title,
            row.author.name,
            Option.getOrNull(Option.map(row.reviewer, (result) => result.name)),
          ]),
        ).toEqual([
          ["Effect", "Ada", null],
          ["Drizzle", "Ada", "Bob"],
          ["Hello", "Bob", null],
        ]);
      }),
    );

    seeded("json: self-references read the inner table under an alias", (db) =>
      Effect.gen(function* () {
        const [boss] = yield* db.insert(emps).values({ name: "Boss" }).returning();
        assert.isDefined(boss);
        yield* db.insert(emps).values([
          { name: "Ben", managerId: boss.id },
          { name: "Ann", managerId: boss.id },
        ]);
        const reports = Relation.many(emps.managerId, { from: emps, orderBy: [asc(emps.name)] });
        const rows = yield* db
          .select({
            name: emps.name,
            manager: Relation.json(Relation.one(emps.managerId, { to: emps })),
            reports: Relation.json(reports.with({ reports })),
          })
          .from(emps)
          .orderBy(asc(emps.id));
        expect(
          rows.map((row) => [
            row.name,
            Option.getOrNull(Option.map(row.manager, (match) => match.name)),
            row.reports.map((report) => [report.name, report.reports.length]),
          ]),
        ).toEqual([
          [
            "Boss",
            null,
            [
              ["Ann", 0],
              ["Ben", 0],
            ],
          ],
          ["Ben", "Boss", []],
          ["Ann", "Boss", []],
        ]);
      }),
    );

    seeded("json: under a filter on the outer rows", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: users.name, posts: Relation.json(Relation.many(posts.authorId)) })
          .from(users)
          .where(eq(users.name, "Bob"));
        expect(rows.map((row) => [row.name, row.posts.map((post) => post.title)])).toEqual([
          ["Bob", ["Hello"]],
        ]);
      }),
    );

    seeded("on: a foreign key's join condition", (db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ title: posts.title, author: users.name })
          .from(posts)
          .innerJoin(users, Relation.on(posts.authorId))
          .orderBy(asc(posts.id));
        expect(rows).toEqual([
          { title: "Effect", author: "Ada" },
          { title: "Drizzle", author: "Ada" },
          { title: "Hello", author: "Bob" },
        ]);
        const reviewed = yield* db
          .select({ title: posts.title, reviewer: users.name })
          .from(posts)
          .innerJoin(users, Relation.on(Relation.one(posts.reviewerId)));
        expect(reviewed).toEqual([{ title: "Drizzle", reviewer: "Bob" }]);
      }),
    );

    void typeErrors;
  });
};
