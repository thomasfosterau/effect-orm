import * as Option from "effect/Option";
/**
 * Combining and narrowing selects: set operations, DISTINCT ON, LATERAL
 * joins, and upserts with WHERE clauses.
 */
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  count,
  Database,
  desc,
  eq,
  except,
  excluded,
  gt,
  inArray,
  Index,
  isNotNull,
  isNull,
  lt,
  scalar,
  sql,
  union,
  unionAll,
} from "@thomasfosterau/effect-orm";
import { SqlBoolean } from "@thomasfosterau/effect-orm/Expr";
import { type Harness, test as registerTest, plain } from "../harness.ts";
import { fixture, makeSchema, seed } from "../schema.ts";

export const combining = (h: Harness) => {
  const { seeded } = fixture(h);
  const pg = h.dialect.name === "postgres";

  /** On SQLite, a Postgres-only feature is a defect when the query is compiled. */
  const postgresOnly = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (a: A) => void) =>
    pg
      ? Effect.map(effect, check)
      : Effect.map(Effect.exit(effect), (exit) => {
          expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true);
        });

  describe("set operations", () => {
    seeded(
      "union drops duplicates, unionAll keeps them, orderBy and limit apply to all",
      (db, state) =>
        Effect.gen(function* () {
          const authors = db.select({ id: state.posts.authorId }).from(state.posts);
          const commenters = db.select({ id: state.comments.authorId }).from(state.comments);
          const orderByResult = yield* authors.union(commenters).orderBy("id");
          expect(orderByResult).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
          const all = yield* authors.unionAll(commenters);
          expect(all).toHaveLength(8);
          const top = yield* unionAll(authors, commenters).orderBy(["id", "desc"]).limit(2);
          expect(top).toEqual([{ id: 3 }, { id: 3 }]);
        }),
    );

    seeded("fields are matched by name, not by position", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name, n: sql`'a'`.mapWith(Schema.String) })
          .from(state.users)
          .where(eq(state.users.id, 1))
          .union(
            db
              .select({ n: sql`'b'`.mapWith(Schema.String), name: state.posts.title })
              .from(state.posts)
              .where(eq(state.posts.id, 4)),
          )
          .orderBy("n");
        expect(rows).toEqual([
          { name: "Ada", n: "a" },
          { name: "Prisma", n: "b" },
        ]);
      }),
    );

    seeded("intersect and except, left to right", (db, state) =>
      Effect.gen(function* () {
        const all = db.select({ id: state.users.id }).from(state.users);
        const authors = db.select({ id: state.posts.authorId }).from(state.posts);
        const commenters = db.select({ id: state.comments.authorId }).from(state.comments);
        const both = yield* authors.intersect(commenters).orderBy("id");
        expect(both).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
        // (all EXCEPT authors) UNION (commenters INTERSECT ...) is not what SQL
        // precedence would make of it unbracketed: each call applies to the result so far.
        const quiet = yield* except(all, authors, commenters).orderBy("id");
        expect(quiet).toEqual([{ id: 4 }]);
        const mixed = yield* all
          .except(authors)
          .union(db.select({ id: state.users.id }).from(state.users).where(eq(state.users.id, 1)))
          .intersect(
            db.select({ id: state.users.id }).from(state.users).where(gt(state.users.id, 1)),
          )
          .orderBy("id");
        // ({4} ∪ {1}) ∩ {2, 3, 4}
        expect(mixed).toEqual([{ id: 4 }]);
      }),
    );

    seeded("an operand with its own orderBy and limit", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* union(
          db
            .select({ v: state.posts.views })
            .from(state.posts)
            .orderBy(desc(state.posts.views))
            .limit(1),
          db.select({ v: state.posts.views }).from(state.posts).orderBy(state.posts.views).limit(1),
        ).orderBy("v");
        expect(rows).toEqual([{ v: 0 }, { v: 100 }]);
      }),
    );

    seeded("a compound query as a subquery and as a source", (db, state) =>
      Effect.gen(function* () {
        const people = db
          .select({ id: state.posts.authorId })
          .from(state.posts)
          .where(eq(state.posts.status, "draft"))
          .unionAll(db.select({ id: state.comments.authorId }).from(state.comments));
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(inArray(state.users.id, people))
          .orderBy(state.users.id);
        expect(rows.map((row) => row.name)).toEqual(["Ada", "Bob", "Cy"]);
        const derived = people.as("p");
        const counts = yield* db
          .select({ id: derived.id, n: count() })
          .from(derived)
          .groupBy(derived.id)
          .orderBy(derived.id);
        expect(counts).toEqual([
          { id: 1, n: 2 },
          { id: 2, n: 1 },
          { id: 3, n: 2 },
        ]);
      }),
    );

    seeded("intersectAll and exceptAll are Postgres only", (db, state) =>
      postgresOnly(
        db
          .select({ id: state.posts.authorId })
          .from(Pg.Table.of(state.posts))
          .exceptAll(db.select({ id: state.comments.authorId }).from(Pg.Table.of(state.comments))),
        (rows) => expect(rows).toEqual([{ id: 1 }, { id: 1 }]),
      ),
    );
  });

  describe("distinct on", () => {
    seeded("selectDistinctOn keeps the first row of each group", (db, state) =>
      postgresOnly(
        db
          .selectDistinctOn([state.posts.authorId], {
            author: state.posts.authorId,
            title: state.posts.title,
          })
          .from(Pg.Table.of(state.posts))
          .orderBy(state.posts.authorId, desc(state.posts.views)),
        (rows) =>
          expect(rows).toEqual([
            { author: 1, title: "Effect" },
            { author: 2, title: "Hello world" },
            { author: 3, title: "Prisma" },
          ]),
      ),
    );

    seeded("a limited subquery is the same expression wherever it is used", (db, state) => {
      const firstComment = scalar(
        db
          .select({ body: state.comments.body })
          .from(Pg.Table.of(state.comments))
          .correlate(state.posts)
          .where(eq(state.comments.postId, state.posts.id))
          .orderBy(state.comments.id)
          .limit(1)
          .offset(0),
      );
      return postgresOnly(
        db
          .selectDistinctOn([firstComment], { body: firstComment })
          .from(Pg.Table.of(state.posts))
          .where(isNotNull(firstComment))
          .orderBy(firstComment)
          .limit(5),
        (rows) => expect(plain(rows)).toEqual([{ body: "Nice" }, { body: "Welcome" }]),
      );
    });
  });

  describe("lateral joins", () => {
    seeded(
      "crossJoinLateral and leftJoinLateral over a limited, correlated subquery",
      (db, state) =>
        Effect.gen(function* () {
          const top = db
            .select({ title: state.posts.title, views: state.posts.views })
            .from(Pg.Table.of(state.posts))
            .correlate(state.users)
            .where(eq(state.posts.authorId, state.users.id))
            .orderBy(desc(state.posts.views))
            .limit(2)
            .as("top");
          yield* postgresOnly(
            db
              .select({ name: state.users.name, title: top.title })
              .from(Pg.Table.of(state.users))
              .crossJoinLateral(top)
              .orderBy(state.users.id, desc(top.views)),
            (rows) =>
              expect(rows).toEqual([
                { name: "Ada", title: "Effect" },
                { name: "Ada", title: "SQL" },
                { name: "Bob", title: "Hello world" },
                { name: "Cy", title: "Prisma" },
              ]),
          );
          yield* postgresOnly(
            db
              .select({ name: state.users.name, title: top.title })
              .from(Pg.Table.of(state.users))
              .leftJoinLateral(top, sql`true`.mapWith(SqlBoolean))
              .where(gt(state.users.id, 2))
              .orderBy(state.users.id),
            (rows) =>
              expect(plain(rows)).toEqual([
                { name: "Cy", title: "Prisma" },
                { name: "Dee", title: null },
              ]),
          );
        }),
    );
  });

  describe("upserts with WHERE", () => {
    seeded("setWhere updates only the rows it holds for; the others stay", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .insert(state.posts)
          .values([
            { id: 1, authorId: 1, title: "Effect 2", views: 50 },
            { id: 4, authorId: 3, title: "Prisma 2", views: 60 },
          ])
          .onConflictDoUpdate({
            target: state.posts.id,
            set: { title: excluded(state.posts.title), views: excluded(state.posts.views) },
            setWhere: lt(state.posts.views, excluded(state.posts.views)),
          })
          .returning({ id: state.posts.id, title: state.posts.title });
        // Only the row whose stored views were lower was updated, and only it is returned.
        expect(rows).toEqual([{ id: 4, title: "Prisma 2" }]);
        const effect = yield* db.select().from(state.posts).where(eq(state.posts.id, 1)).one();
        expect(effect).toMatchObject({ title: "Effect", views: 100 });
      }),
    );

    const schema = makeSchema(h.columns);
    const nameWithoutBio = Index.make("users_name_no_bio", schema.users, [schema.users.name], {
      unique: true,
      where: isNull(schema.users.bio),
    });
    const app = Database.make("app", { ...schema.app.objects, nameWithoutBio });
    registerTest(h, "targetWhere and where name a partial unique index", () =>
      Effect.gen(function* () {
        yield* h.migrator.apply(app);
        const db = yield* Client.make(app);
        yield* seed(schema, db);
        // Bob has no bio, so a second Bob without one conflicts on the partial index.
        yield* db
          .insert(schema.users)
          .values({ name: "Bob", email: "bob2@example.com", age: 99 })
          .onConflictDoUpdate({
            target: schema.users.name,
            targetWhere: isNull(schema.users.bio),
            set: { age: excluded(schema.users.age) },
          });
        yield* db
          .insert(schema.users)
          .values({ name: "Bob", email: "bob3@example.com" })
          .onConflictDoNothing({ target: schema.users.name, where: isNull(schema.users.bio) });
        const bobs = yield* db
          .select({ email: schema.users.email, age: schema.users.age })
          .from(schema.users)
          .where(eq(schema.users.name, "Bob"));
        expect(bobs).toEqual([{ email: "bob@example.com", age: Option.some(99) }]);
      }),
    );
  });
};
