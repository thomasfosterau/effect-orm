/**
 * Tables made from Effect Schemas (`Table.fromSchema` and the dialect
 * packages' versions): created by the migrator, and rows round-trip as the
 * schema's types, whatever each driver returns.
 */
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Model from "effect/schema/Model";
import * as SqlModel from "effect/sql/SqlModel";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, expect } from "vite-plus/test";
import { Client, Column, Database, eq, Relation, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import {
  type Env,
  ExpectationError,
  type Harness,
  rawQuery,
  test as registerTest,
} from "../harness.ts";
import * as Record from "effect/Record";

class Member extends Schema.Class<Member>("Member")({
  id: Schema.Int,
  email: Schema.String.check(Schema.isMaxLength(320)),
  bio: Schema.OptionFromNullOr(Schema.String),
  isAdmin: Schema.Boolean,
  role: Schema.Literals(["member", "owner"]),
  score: Schema.Finite,
  visits: Schema.BigInt,
  joinedAt: Schema.DateTimeUtc,
  // stored as text, read as a DateTime: the field's encoded side is stored
  seenAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
}) {}

const Meta = Schema.Struct({ isPinned: Schema.Boolean, at: Schema.DateTimeUtc });

const Note = Schema.Struct({
  id: Schema.Int,
  memberId: Schema.Int,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  meta: Schema.OptionFromNullOr(Meta),
});

const at = DateTime.makeUnsafe("2026-12-12T01:02:03.456Z");

export const fromSchema = (h: Harness) => {
  const members = Table.fromSchema("members", Member, {
    id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    email: (columnBuilder) => columnBuilder.unique(),
  });

  // JSON documents need a column of the dialect: here the harness's, see
  // the dialect tests below for Pg/Sqlite.Table.fromSchema inferring them
  const notes = Table.fromSchema("notes", Note, {
    id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    memberId: (columnBuilder) =>
      columnBuilder.references(() => members.id, { onDelete: "cascade" }),
    tags: h.columns.json(Note.fields.tags),
    meta: h.columns.json(Schema.toCodecJson(Meta)).nullable(),
  });
  const notesOf = Relation.many(notes.memberId);

  const app = Database.make("app", { members, notes });

  const test = <A, E>(
    name: string,
    transform: (db: Client.Client<typeof app>) => Effect.Effect<A, E, Env>,
  ) =>
    registerTest(h, name, () =>
      Effect.gen(function* () {
        yield* h.migrator.apply(app);
        const db = yield* Client.make(app);
        return yield* transform(db);
      }),
    );

  const ada = {
    email: "ada@example.com",
    bio: Option.none<string>(),
    isAdmin: true,
    role: "owner",
    score: 1.5,
    visits: 42n,
    joinedAt: at,
    seenAt: Option.some(at),
  } as const;

  describe("tables from schemas", () => {
    test("infers SQL types from the schema", () =>
      Effect.sync(() => {
        const types = Record.fromEntries(
          Record.toEntries(Table.getColumns(members)).map(([key, column]) => [
            key,
            column.config.sqlType,
          ]),
        );
        expect(types).toEqual({
          id: "integer",
          email: "varchar(320)",
          bio: "text",
          isAdmin: "boolean",
          role: "text",
          score: "double precision",
          visits: "bigint",
          joinedAt: "timestamp with time zone",
          seenAt: "text",
        });
        expect(Table.getColumns(members).bio.config.notNull).toBe(false);
      }));

    test("rows round-trip as the schema's types", (db) =>
      Effect.gen(function* () {
        const [inserted] = yield* db.insert(members).values(ada).returning();
        expect(inserted?.id).toBe(1);
        const [row] = yield* db.select().from(members).where(eq(members.email, ada.email));
        assert.isDefined(row);
        expect(row).toEqual({ id: 1, ...ada });
        // a row is the class's fields, so it makes an instance
        expect(new Member(row).isAdmin).toBe(true);
      }));

    test("overrides: JSON columns and a foreign key, loaded by a relation", (db) =>
      Effect.gen(function* () {
        yield* db.insert(members).values(ada);
        yield* db.insert(notes).values([
          { memberId: 1, body: "a", tags: ["x", "y"], meta: { isPinned: true, at } },
          { memberId: 1, body: "b", tags: [], meta: Option.none() },
        ]);
        const rows = yield* db.select().from(notes).orderBy(notes.id);
        expect(rows).toEqual([
          {
            id: 1,
            memberId: 1,
            body: "a",
            tags: ["x", "y"],
            meta: Option.some({ isPinned: true, at }),
          },
          { id: 2, memberId: 1, body: "b", tags: [], meta: Option.none() },
        ]);
        const [loaded] = yield* db
          .select()
          .from(members)
          .pipe(Relation.load(db, { notes: notesOf }));
        expect(loaded?.notes.map((note) => note.body)).toEqual(["a", "b"]);
      }));
  });

  describe("tables from models", () => {
    class Article extends Model.Class<Article>("Article")({
      id: Model.GeneratedByDb(Schema.Int),
      ref: Model.UuidV4Insert(Schema.String.pipe(Schema.brand("ArticleRef"))),
      title: Schema.String,
      secret: Model.Sensitive(Schema.String),
      createdAt: Model.DateTimeInsert,
    }) {}
    const articles = Table.fromModel("articles", Article, {
      id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    });
    const modelApp = Database.make("app", { articles });

    registerTest(h, "fills app defaults and leaves the database's to it", () =>
      Effect.gen(function* () {
        yield* h.migrator.apply(modelApp);
        const db = yield* Client.make(modelApp);
        const before = yield* DateTime.now;
        yield* db.insert(articles).values({ title: "Hello", secret: "s" });
        const [row] = yield* db.select().from(articles);
        assert.isDefined(row);
        expect(row?.id).toBe(1);
        expect(row?.ref).toMatch(/^[0-9a-f-]{36}$/);
        expect(DateTime.isGreaterThanOrEqualTo(row.createdAt, DateTime.removeTime(before))).toBe(
          true,
        );
        expect(Table.getColumns(articles).createdAt.config.sqlType).toBe("text");
      }),
    );

    class Draft extends Model.Class<Draft>("Draft")({
      id: Model.GeneratedByDb(Schema.Int),
      title: Schema.String,
      // An asynchronous constructor default: running it at compile time died.
      label: Model.Field({
        select: Schema.String,
        insert: Schema.String.pipe(
          Schema.withConstructorDefault(
            Effect.tryPromise({
              try: () => Promise.resolve("later"),
              catch: () => new ExpectationError({ message: "Promise.resolve rejected" }),
            }).pipe(Effect.orDie),
          ),
        ),
      }),
      createdAt: Model.DateTimeInsert,
    }) {}
    const drafts = Table.fromModel("drafts", Draft, {
      id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    });
    const draftApp = Database.make("app", { drafts });

    registerTest(h, "runs model defaults when the insert runs, with the caller's services", () =>
      Effect.gen(function* () {
        yield* h.migrator.apply(draftApp);
        const db = yield* Client.make(draftApp);
        const insert = db.insert(drafts).values({ title: "Hello" });
        yield* TestClock.setTime(DateTime.toEpochMillis(at));
        yield* insert;
        yield* TestClock.adjust("1 hour");
        yield* insert;
        const rows = yield* db.select().from(drafts).orderBy(drafts.id);
        expect(rows.map((row) => [row.label, DateTime.toEpochMillis(row.createdAt)])).toEqual([
          ["later", DateTime.toEpochMillis(at)],
          ["later", DateTime.toEpochMillis(at) + 3_600_000],
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    // SqlModel decodes with the model's own schemas, so a driver's bigint
    // integers (SafeIntegers) fail there; the table's columns decode them.
    describe.skipIf(h.safeIntegers)("without SafeIntegers", () => {
      registerTest(h, "the same class works with SqlModel.makeRepository", () =>
        Effect.gen(function* () {
          yield* h.migrator.apply(modelApp);
          const db = yield* Client.make(modelApp);
          const repo = yield* SqlModel.makeRepository(Article, {
            tableName: "articles",
            spanPrefix: "Article",
            idColumn: "ref",
          });
          const inserted = yield* repo.insert(
            Article.insert.make({ title: "Via SqlModel", secret: "s" }),
          );
          expect(inserted.id).toBe(1);
          const [row] = yield* db
            .select({ title: articles.title, ref: articles.ref })
            .from(articles);
          expect(row).toEqual({ title: "Via SqlModel", ref: inserted.ref });
        }),
      );
    });
  });

  describe("tables from schemas: annotations", () => {
    class Profile extends Schema.Class<Profile>("Profile")(
      {
        profileId: Schema.Int,
        displayName: Schema.String.annotate({ sqlColumn: { name: "shown_as" } }),
        homePage: Schema.OptionFromNullOr(
          Schema.String.annotate({ sqlColumn: { type: "varchar(2048)" } }),
        ),
        lastSeenAt: Schema.DateTimeUtc,
      },
      { sqlTable: { naming: "snake_case" } },
    ) {}
    const profiles = Table.fromSchema("profiles", Profile, {
      profileId: (columnBuilder) => columnBuilder.primaryKey(),
      lastSeenAt: (columnBuilder) => columnBuilder.named("seen"),
    });
    const annotatedApp = Database.make("app", { profiles });

    registerTest(h, "names and types columns from annotations", () =>
      Effect.gen(function* () {
        const columns = Record.values(Table.getColumns(profiles)).map((value) => [
          value.name,
          value.config.sqlType,
        ]);
        expect(columns).toEqual([
          ["profile_id", "integer"],
          ["shown_as", "text"],
          ["home_page", "varchar(2048)"],
          ["seen", "timestamp with time zone"],
        ]);
        yield* h.migrator.apply(annotatedApp);
        const db = yield* Client.make(annotatedApp);
        const row = {
          profileId: 1,
          displayName: "Ada",
          homePage: Option.none<string>(),
          lastSeenAt: at,
        };
        yield* db.insert(profiles).values(row);
        expect(yield* db.select().from(profiles)).toEqual([row]);
        const raw = yield* rawQuery("SELECT profile_id, shown_as, home_page, seen FROM profiles");
        expect(raw).toHaveLength(1);
      }),
    );
  });

  describe.runIf(h.dialect.name === "postgres")("tables from schemas: Postgres types", () => {
    const Upload = Schema.Struct({
      id: Schema.String.check(Schema.isUUID()),
      takenAt: Schema.Date,
      data: Schema.Uint8Array,
    });
    const uploads = Pg.Table.fromSchema("uploads", Upload, {
      id: (columnBuilder) => columnBuilder.primaryKey(),
    });
    const docs = Pg.Table.fromSchema("docs", Note, {
      id: (columnBuilder) => columnBuilder.primaryKey(),
    });
    const pgApp = Database.make("app", { uploads, docs });

    registerTest(h, "stores arrays and structs as jsonb", () =>
      Effect.gen(function* () {
        expect(Table.getColumns(docs).tags.config.sqlType).toBe("jsonb");
        yield* h.migrator.apply(pgApp);
        const db = yield* Client.make(pgApp);
        const row = {
          id: 1,
          memberId: 1,
          body: "a",
          tags: ["x"],
          meta: Option.some({ isPinned: true, at }),
        };
        yield* db.insert(docs).values([row, { ...row, id: 2, meta: Option.none() }]);
        expect(yield* db.select().from(docs).orderBy(docs.id)).toEqual([
          row,
          { ...row, id: 2, meta: Option.none() },
        ]);
      }),
    );

    registerTest(h, "stores UUIDs, Dates and bytes", () =>
      Effect.gen(function* () {
        expect(
          Record.values(Table.getColumns(uploads)).map((value) => value.config.sqlType),
        ).toEqual(["uuid", "timestamptz", "bytea"]);
        yield* h.migrator.apply(pgApp);
        const db = yield* Client.make(pgApp);
        const row = {
          id: "0b5e3f1c-4b5e-4c6a-9d7e-2f8a1b3c4d5e",
          takenAt: new Date("2026-12-12T01:02:03.000Z"),
          data: new Uint8Array([1, 2, 255]),
        };
        yield* db.insert(uploads).values(row);
        const rows = yield* db.select().from(uploads);
        expect(rows).toEqual([row]);
      }),
    );
  });
  describe.skipIf(h.dialect.name === "postgres")("tables from schemas: SQLite types", () => {
    const Blob = Schema.Struct({ id: Schema.Int, data: Schema.Uint8Array });
    const blobs = Sqlite.Table.fromSchema("blobs", Blob, {
      id: (columnBuilder) => columnBuilder.primaryKey(),
    });
    const docs = Sqlite.Table.fromSchema("docs", Note, {
      id: (columnBuilder) => columnBuilder.primaryKey(),
    });
    const liteApp = Database.make("app", { blobs, docs });

    registerTest(h, "stores arrays and structs as JSON text", () =>
      Effect.gen(function* () {
        expect(Table.getColumns(docs).tags.config.sqlType).toBe("TEXT");
        yield* h.migrator.apply(liteApp);
        const db = yield* Client.make(liteApp);
        const row = {
          id: 1,
          memberId: 1,
          body: "a",
          tags: ["x"],
          meta: Option.some({ isPinned: true, at }),
        };
        yield* db.insert(docs).values([row, { ...row, id: 2, meta: Option.none() }]);
        expect(yield* db.select().from(docs).orderBy(docs.id)).toEqual([
          row,
          { ...row, id: 2, meta: Option.none() },
        ]);
      }),
    );

    registerTest(h, "stores bytes as a BLOB", () =>
      Effect.gen(function* () {
        expect(Table.getColumns(blobs).data.config.sqlType).toBe("BLOB");
        yield* h.migrator.apply(liteApp);
        const db = yield* Client.make(liteApp);
        yield* db.insert(blobs).values({ id: 1, data: new Uint8Array([1, 2, 255]) });
        const rows = yield* db.select().from(blobs);
        expect(rows).toEqual([{ id: 1, data: new Uint8Array([1, 2, 255]) }]);
      }),
    );
  });

  describe("Column.fromSchema", () => {
    registerTest(h, "throws, naming the field, when there is no column", () =>
      Effect.sync(() => {
        expect(() =>
          // @ts-expect-error tags needs an override
          Table.fromSchema("bad", Schema.Struct({ tags: Schema.Array(Schema.String) })),
        ).toThrow(/field "tags".*override/);
        expect(Column.fromSchema(Schema.Int).config.sqlType).toBe("integer");
      }),
    );
  });
};
