import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { describe, expect, it } from "vite-plus/test";
import { Orm } from "@effect-orm/core";
import { Ddl, layer } from "../src/index.ts";
import { makeDb, posts, users } from "./schema.ts";

type Db = Effect.Success<typeof makeDb>;

/** Each test gets a fresh in-memory database with the schema created. */
const withDb = <A, E>(f: (db: Db) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* Ddl.create(users, posts);
    const db = yield* makeDb;
    return yield* f(db);
  }).pipe(Effect.provide(layer({ filename: ":memory:" })));

const run = <A, E>(f: (db: Db) => Effect.Effect<A, E>) => Effect.runPromise(withDb(f));
const runExit = <A, E>(f: (db: Db) => Effect.Effect<A, E>) => Effect.runPromiseExit(withDb(f));

const seed = (db: Db) =>
  Effect.gen(function* () {
    const [ada, bob] = yield* db.users.insertMany([
      { name: "Ada", email: "ada@example.com", isAdmin: true },
      { name: "Bob", email: "bob@example.com", bio: "hi" },
    ]);
    yield* db.posts.insertMany([
      { authorId: ada!.id, title: "Effect", status: "published", meta: { tags: ["fp", "ts"] } },
      { authorId: ada!.id, title: "Drizzle", reviewerId: bob!.id },
      { authorId: bob!.id, title: "Hello", views: 10 },
    ]);
    return { ada: ada!, bob: bob! };
  });

describe("insert", () => {
  it("returns the stored row with defaults applied and decoded", () =>
    run((db) =>
      Effect.gen(function* () {
        const row = yield* db.users.insert({ name: "Ada", email: "ada@example.com" });
        expect(row).toMatchObject({ id: 1, name: "Ada", isAdmin: false, bio: null });
        expect(DateTime.isDateTime(row.createdAt)).toBe(true);
      }),
    ));

  it("stores the encoded form (column names, bits, JSON text)", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const [u] = yield* db.sql`SELECT "isAdmin", "created_at" FROM "users" WHERE "id" = 1`;
        expect(u!.isAdmin).toBe(1);
        expect(typeof u!.created_at).toBe("number");
        const [p] = yield* db.sql`SELECT "meta", "author_id" FROM "posts" WHERE "id" = 1`;
        expect(p).toEqual({ meta: '{"tags":["fp","ts"]}', author_id: 1 });
      }),
    ));

  it("fails with a typed SqlError on unique violations", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const reason = yield* db.users.insert({ name: "Imposter", email: "ada@example.com" }).pipe(
          Effect.map(() => "inserted"),
          Effect.catchTag("SqlError", (e) => Effect.succeed(e.reason._tag)),
        );
        expect(reason).toBe("UniqueViolation");
      }),
    ));

  it("fails with a SchemaError when a value breaks its column schema", () =>
    run((db) =>
      db.posts.insert({ authorId: 1.5, title: "bad" }).pipe(
        Effect.map(() => "inserted"),
        Effect.catchTag("SchemaError", () => Effect.succeed("schema-error")),
        Effect.tap((r) => Effect.sync(() => expect(r).toBe("schema-error"))),
      ),
    ));
});

describe("findMany", () => {
  it("filters with equality, null and operators", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const titles = (rows: ReadonlyArray<{ title: string }>) => rows.map((r) => r.title);
        expect(titles(yield* db.posts.findMany({ where: { status: "published" } }))).toEqual([
          "Effect",
        ]);
        expect(
          titles(yield* db.posts.findMany({ where: { reviewerId: null }, orderBy: { id: "asc" } })),
        ).toEqual(["Effect", "Hello"]);
        expect(titles(yield* db.posts.findMany({ where: { views: Orm.gt(5) } }))).toEqual([
          "Hello",
        ]);
        expect(
          titles(
            yield* db.posts.findMany({
              where: { title: Orm.inArray(["Hello", "Drizzle"]) },
              orderBy: { title: "asc" },
            }),
          ),
        ).toEqual(["Drizzle", "Hello"]);
        expect(titles(yield* db.posts.findMany({ where: { title: Orm.like("%z%") } }))).toEqual([
          "Drizzle",
        ]);
        expect(yield* db.posts.findMany({ where: { title: Orm.inArray([]) } })).toEqual([]);
      }),
    ));

  it("encodes filter values with the column schema", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const admins = yield* db.users.findMany({ where: { isAdmin: true } });
        expect(admins.map((u) => u.name)).toEqual(["Ada"]);
      }),
    ));

  it("accepts hand-written fragments with typed column identifiers", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.posts.findMany({
          where: (c, sql) => sql`${c.views} + 1 > ${5} OR ${c.title} = ${"Effect"}`,
          orderBy: { views: "desc" },
          limit: 10,
        });
        expect(rows.map((r) => r.title)).toEqual(["Hello", "Effect"]);
      }),
    ));

  it("orders, limits and offsets", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.posts.findMany({ orderBy: { title: "asc" }, limit: 1, offset: 1 });
        expect(rows.map((r) => r.title)).toEqual(["Effect"]);
      }),
    ));

  it("loads nested relations without N+1", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.posts.findMany({
          orderBy: { id: "asc" },
          with: { author: { with: { posts: { orderBy: { id: "desc" } } } }, reviewer: true },
        });
        expect(
          rows.map((p) => [
            p.title,
            p.author.name,
            p.author.posts.map((x) => x.title),
            p.reviewer?.name ?? null,
          ]),
        ).toEqual([
          ["Effect", "Ada", ["Drizzle", "Effect"], null],
          ["Drizzle", "Ada", ["Drizzle", "Effect"], "Bob"],
          ["Hello", "Bob", ["Hello"], null],
        ]);
      }),
    ));

  it("filters relations and returns empty arrays for no children", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.users.findMany({
          orderBy: { id: "asc" },
          with: { posts: { where: { status: "published" } }, reviews: true },
        });
        expect(rows.map((u) => [u.name, u.posts.length, u.reviews.length])).toEqual([
          ["Ada", 1, 0],
          ["Bob", 0, 1],
        ]);
      }),
    ));

  it("findFirst returns an Option", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        expect(
          Option.map(
            yield* db.users.findFirst({ where: { email: "bob@example.com" } }),
            (u) => u.name,
          ),
        ).toEqual(Option.some("Bob"));
        expect(Option.isNone(yield* db.users.findFirst({ where: { name: "Nobody" } }))).toBe(true);
      }),
    ));
});

/** Count the SQL statements an effect runs, via the driver's spans. */
const countQueries = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return effect.pipe(
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.map((a) => [a, spans.filter((s) => s.name === "sqlite").length] as const),
  );
};

describe("query counts", () => {
  it("batches concurrent findById calls into one query", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const [rows, queries] = yield* countQueries(
          Effect.forEach([2, 1, 2, 1], (id) => db.users.findById(id), { concurrency: "unbounded" }),
        );
        expect(rows.map((u) => u.name)).toEqual(["Bob", "Ada", "Bob", "Ada"]);
        expect(queries).toBe(1);
      }),
    ));

  it("loads each relation level with one query", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const [, queries] = yield* countQueries(
          db.posts.findMany({ with: { author: { with: { posts: true } }, reviewer: true } }),
        );
        expect(queries).toBe(4); // posts, authors, reviewers, authors' posts
      }),
    ));
});

describe("findById", () => {
  it("batches concurrent lookups into a single query", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* Effect.forEach([2, 1, 2], (id) => db.users.findById(id), {
          concurrency: "unbounded",
        });
        expect(rows.map((u) => u.name)).toEqual(["Bob", "Ada", "Bob"]);
      }),
    ));

  it("supports `with` and fails with NoSuchElementError when missing", async () => {
    await run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const ada = yield* db.users.findById(1, { with: { posts: true } });
        expect(ada.posts.map((p) => p.title).sort()).toEqual(["Drizzle", "Effect"]);
      }),
    );
    const exit = await runExit((db) => db.users.findById(42));
    expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/NoSuchElementError/);
  });
});

describe("update / delete", () => {
  it("updates matching rows and returns them", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.posts.update({ title: "Hello" }, { status: "published", views: 11 });
        expect(rows.map((r) => [r.title, r.status, r.views])).toEqual([["Hello", "published", 11]]);
        const bumped = yield* db.posts.update((c, sql) => sql`${c.views} > ${0}`, {
          reviewerId: null,
        });
        expect(bumped.length).toBe(1);
      }),
    ));

  it("deletes matching rows, and needs Orm.all to delete everything", async () => {
    await run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const gone = yield* db.posts.delete({ reviewerId: null });
        expect(gone.map((r) => r.id).sort((a, b) => a - b)).toEqual([1, 3]);
        yield* db.posts.delete(Orm.all);
        expect(yield* db.posts.findMany()).toEqual([]);
      }),
    );
    const exit = await runExit((db) => db.posts.delete({}));
    expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/without a filter/);
  });

  it("runs in a transaction and rolls back on failure", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const error = yield* db
          .transaction(
            Effect.gen(function* () {
              yield* db.users.update(Orm.all, { name: "Changed" });
              return yield* Effect.fail("boom" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(error).toBe("boom");
        expect((yield* db.users.findMany({ orderBy: { id: "asc" } })).map((u) => u.name)).toEqual([
          "Ada",
          "Bob",
        ]);
      }),
    ));
});

describe("query", () => {
  it("decodes hand-written SQL as table rows", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        const rows = yield* db.posts.query(
          (c, sql) =>
            sql`SELECT ${c.$table}.* FROM ${c.$table} JOIN "users" ON "users"."id" = ${c.authorId} WHERE "users"."name" = ${"Bob"}`,
        );
        expect(rows.map((r) => [r.title, r.meta.tags])).toEqual([["Hello", []]]);
      }),
    ));

  it("surfaces bad data as a SchemaError", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        yield* db.sql`UPDATE "posts" SET "status" = 'archived' WHERE "id" = 1`;
        const result = yield* db.posts.findMany().pipe(
          Effect.map(() => "decoded"),
          Effect.catchTag("SchemaError", () => Effect.succeed("schema-error")),
        );
        expect(result).toBe("schema-error");
      }),
    ));
});

describe("Ddl", () => {
  it("renders CREATE TABLE", () => {
    expect(Ddl.createTable(posts)).toMatchInlineSnapshot(`
      "CREATE TABLE "posts" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "author_id" INTEGER NOT NULL REFERENCES "users"("id"),
        "title" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'draft',
        "views" INTEGER NOT NULL DEFAULT 0,
        "meta" TEXT NOT NULL DEFAULT '{"tags":[]}',
        "reviewer_id" INTEGER REFERENCES "users"("id")
      )"
    `);
  });
});
