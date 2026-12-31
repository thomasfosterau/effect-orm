import { plain } from "./plain.ts";
import { PgliteClient } from "@effect/sql-pglite";
import type { SqlClient } from "effect/sql";
import * as Record from "effect/Record";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Constraint, Database, eq, sql, Table, View } from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionTree } from "../src/index.ts";

const catalogue = PgSchema.make("catalogue");

const tree = VersionTree.define({
  work: { columns: { title: Column.text() } },
  book: {
    parent: "work",
    leaf: { pages: Column.integer().nullable() },
    keyed: { name: "locale", columns: { blurb: Column.text().nullable() } },
  },
  film: { parent: "work", leaf: { minutes: Column.integer().nullable() } },
});

const tables = VersionTree.tables(tree, {
  schema: catalogue,
  root: {
    identityColumns: { slug: Column.text().nullable() },
    versionColumns: { proposedBy: Column.text().nullable().named("proposed_by") },
    pointers: ["live"],
  },
});

const views = VersionTree.views(tree, tables, {
  schema: catalogue,
  pointers: { live: ["book"] },
  branches: {
    work: {
      project: (_leaf, columns) => ({
        search: sql`to_tsvector('simple', coalesce(${columns["title"]}, ''))`.as(Schema.String),
      }),
    },
  },
});

const app = Database.make("app", catalogue, VersionTree.group(tables, views));

const run = <A, E>(effect: Effect.Effect<A, E, PgliteClient.PgliteClient | SqlClient.SqlClient>) =>
  Effect.provide(effect, PgliteClient.layer());

const id = "6d4a8a5c-0b0e-4f5a-9b67-1f6f0f0c1d2e";
const other = "7e5b9b6d-1c1f-4a6b-8c78-2a7a1a1d2e3f";

describe("VersionTree", () => {
  it("names every table and view canonically", () => {
    expect(Table.getName(tables.root.identity)).toBe("node");
    expect(Table.getName(tables.root.version)).toBe("node_version");
    expect(Table.getName(tables.levels.book.version)).toBe("book_version");
    expect(Table.getName(tables.keyed.book)).toBe("book_locale");
    expect(Table.getName(tables.pointers.live)).toBe("live_pointer");
    expect(Record.keys(Table.getColumns(views.leaves.book))).toEqual([
      "id",
      "version",
      "action",
      "slug",
      "title",
      "pages",
      "timestamp",
      "createdAt",
    ]);
    expect(Record.keys(Table.getColumns(views.branches.work))).toEqual([
      "id",
      "version",
      "action",
      "type",
      "slug",
      "title",
      "timestamp",
      "createdAt",
      "search",
    ]);
    expect(View.getConfig(views.leaves.book).name).toBe("book_view");
  });

  it("refuses inconsistent declarations", () => {
    expect(() =>
      VersionTree.define({ a: { columns: { id: Column.text() } }, b: { parent: "a", leaf: {} } }),
    ).toThrow(/the tree's own/);
    expect(() => VersionTree.define({ a: {} })).toThrow(/no leaf below/);
    expect(() =>
      VersionTree.define({
        a: { columns: { title: Column.text() } },
        b: { parent: "a", leaf: { title: Column.text() } },
      }),
    ).toThrow(/collides/);
  });

  it("renames views, and refuses names it can't give", () => {
    const renamed = VersionTree.views(tree, tables, {
      schema: catalogue,
      pointers: { live: ["book"] },
      branches: { work: true },
      names: {
        book_view: "current_book",
        book_locale_view: "book_translation",
        book_live_view: "published_book",
        work_view: "any_work",
      },
    });
    const { book, film } = renamed.leaves;
    expect(Table.getName(book)).toBe("current_book");
    expectTypeOf<Table.Name<typeof book>>().toEqualTypeOf<"current_book">();
    expect(Table.getName(film)).toBe("film_view");
    expectTypeOf<Table.Name<typeof film>>().toEqualTypeOf<"film_view">();
    expect(Table.getName(renamed.keyed.book)).toBe("book_translation");
    expectTypeOf<Table.Name<typeof renamed.keyed.book>>().toEqualTypeOf<"book_translation">();
    const live = renamed.pointers.live.leaves.book;
    expect(Table.getName(live)).toBe("published_book");
    expectTypeOf<Table.Name<typeof live>>().toEqualTypeOf<"published_book">();
    expect(Table.getName(renamed.branches.work)).toBe("any_work");
    expectTypeOf<Table.Name<typeof renamed.branches.work>>().toEqualTypeOf<"any_work">();

    expect(() => VersionTree.views(tree, tables, { names: { bok_view: "current_book" } })).toThrow(
      /"bok_view" is not a view of the tree/,
    );
    expect(() => VersionTree.views(tree, tables, { names: { book_view: "film_view" } })).toThrow(
      /two views would be named "film_view"/,
    );
  });

  it.effect("puts constraints on the root version table", () =>
    run(
      Effect.gen(function* () {
        const entityTree = VersionTree.define({ entity: { leaf: { label: Column.text() } } });
        const constrained = VersionTree.tables(entityTree, {
          root: {
            versionConstraints: () => [
              Constraint.check(
                "valid_version",
                sql`(action = 'create') = (version = 0)`.as(Schema.Boolean),
              ),
            ],
          },
        });
        const constrainedApp = Database.make("constrained", VersionTree.group(constrained));
        yield* Migrator.apply(constrainedApp);
        const db = yield* Client.make(constrainedApp);
        const { identity, version } = constrained.root;
        yield* db.insert(identity).values({ id, type: "entity" });
        yield* db.insert(version).values({ id, version: 0n, action: "create" });
        const failure = yield* Effect.flip(
          db.insert(version).values({ id, version: 1n, action: "create" }),
        );
        expect(failure).toMatchObject({
          _tag: "CheckViolation",
          constraint: Option.some("valid_version"),
        });
      }),
    ),
  );

  it("keeps the actor column's string name option backwards-compatible", () => {
    const conventional = VersionTree.tables(tree);
    expectTypeOf<
      NonNullable<Table.Insert<typeof conventional.root.version>["actor"]>
    >().toEqualTypeOf<string | Option.Option<string>>();

    const named = VersionTree.tables(tree, { root: { actorColumn: "written_by" } });
    const actor = Table.getColumns(named.root.version).actor;
    expect(actor.name).toBe("written_by");
    expect(actor.config.sqlType).toBe("text");
    expect(actor.config.notNull).toBe(false);
    expectTypeOf<NonNullable<Table.Insert<typeof named.root.version>["actor"]>>().toEqualTypeOf<
      string | Option.Option<string>
    >();

    const unnamed = VersionTree.tables(tree, {
      root: { actorColumn: Column.uuid().nullable() },
    });
    expect(Table.getColumns(unnamed.root.version).actor.name).toBe("actor");
  });

  it.effect("accepts a typed actor column with a foreign key", () =>
    run(
      Effect.gen(function* () {
        const actorTree = VersionTree.define({ entity: { leaf: { label: Column.text() } } });
        const users = Table.make("users", { id: Column.uuid().primaryKey() });
        const actorTables = VersionTree.tables(actorTree, {
          root: {
            actorColumn: Column.uuid()
              .nullable()
              .named("user_id")
              .references(() => users.id, { onDelete: "set null" }),
            pointers: ["live"],
          },
        });
        const actorApp = Database.make("actor-app", users, VersionTree.group(actorTables));
        expectTypeOf<
          NonNullable<Table.Insert<typeof actorTables.root.version>["actor"]>
        >().toEqualTypeOf<string | Option.Option<string>>();
        expectTypeOf<
          NonNullable<Table.Insert<typeof actorTables.pointers.live>["actor"]>
        >().toEqualTypeOf<string | Option.Option<string>>();
        expect(Table.getColumns(actorTables.pointers.live).actor.name).toBe("user_id");
        expect(Table.getColumns(actorTables.pointers.live).actor.config.sqlType).toBe("uuid");

        const plan = yield* Migrator.apply(actorApp);
        expect(plan.statements.join("\n")).toContain(
          `"user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL`,
        );

        const db = yield* Client.make(actorApp);
        const userId = "9a6b4f0e-2d31-4f6a-8f42-2f0f52f88f42";
        yield* db.insert(users).values({ id: userId });
        yield* db.insert(actorTables.root.identity).values({ id, type: "entity" });
        yield* db.insert(actorTables.root.version).values({
          id,
          version: 0n,
          action: "create",
          actor: userId,
        });
        yield* db.deleteFrom(users).where(eq(users.id, userId));
        expect(
          yield* db
            .select({ actor: actorTables.root.version.actor })
            .from(actorTables.root.version),
        ).toEqual([{ actor: Option.none() }]);
      }),
    ),
  );

  it.effect("migrates, and its views fail closed at the head", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const { identity, version } = tables.root;
        yield* db.insert(identity).values({ id, type: "book", slug: "dune" });
        yield* db.insert(tables.levels.work.stable).values({ id, type: "book" });
        yield* db.insert(tables.levels.book.stable).values({ id, type: "book" });
        const write = Effect.fnUntraced(function* ([value, action, title, pages]: readonly [
          bigint,
          "create" | "update",
          string,
          number,
        ]) {
          yield* db.insert(version).values({ id, version: value, action, actor: "ada" });
          yield* db.insert(tables.levels.work.version).values({ id, version: value, title });
          yield* db.insert(tables.levels.book.version).values({ id, version: value, pages });
        });
        yield* Effect.forEach(
          [
            [0n, "create", "Dune", 412],
            [1n, "update", "Dune (1965)", 412],
          ] as const,
          write,
          { concurrency: 1, discard: true },
        );
        yield* db
          .insert(tables.keyed.book)
          .values({ id, version: 1n, locale: "fr", blurb: "Épice" });
        // A film whose head is missing its leaf row: fails closed.
        yield* db.insert(identity).values({ id: other, type: "film" });
        yield* db.insert(tables.levels.work.stable).values({ id: other, type: "film" });
        yield* db.insert(tables.levels.film.stable).values({ id: other, type: "film" });
        yield* db.insert(version).values({ id: other, version: 0n, action: "create" });
        yield* db
          .insert(tables.levels.work.version)
          .values({ id: other, version: 0n, title: "Alien" });
        yield* db
          .insert(tables.levels.film.version)
          .values({ id: other, version: 0n, minutes: 117 });
        yield* db.insert(version).values({ id: other, version: 1n, action: "update" });
        yield* db
          .insert(tables.levels.work.version)
          .values({ id: other, version: 1n, title: "Alien (1979)" });

        const books = yield* db.select().from(views.leaves.book);
        expect(
          plain(
            books.map(({ id: rowId, version: rowVersion, action, title, pages, slug }) => ({
              id: rowId,
              version: rowVersion,
              action,
              title,
              pages,
              slug,
            })),
          ),
        ).toEqual([
          { id, version: 1n, action: "update", title: "Dune (1965)", pages: 412, slug: "dune" },
        ]);
        expect(yield* db.select().from(views.leaves.film)).toEqual([]);

        const locales = yield* db
          .select({ locale: views.keyed.book.locale, blurb: views.keyed.book.blurb })
          .from(views.keyed.book);
        expect(plain(locales)).toEqual([{ locale: "fr", blurb: "Épice" }]);

        const works = yield* db
          .select({
            id: views.branches.work.id,
            type: views.branches.work.type,
            search: views.branches.work.search,
          })
          .from(views.branches.work);
        expect(works).toEqual([{ id, type: "book", search: "'1965':2 'dune':1" }]);

        // The pointer: nothing live yet; then version 0; then cleared.
        expect(yield* db.select().from(views.pointers.live.leaves.book)).toEqual([]);
        yield* db.insert(tables.pointers.live).values({ id, version: 0n });
        const live = yield* db
          .select({
            version: views.pointers.live.leaves.book.version,
            title: views.pointers.live.leaves.book.title,
            action: views.pointers.live.leaves.book.action,
          })
          .from(views.pointers.live.leaves.book);
        expect(live).toEqual([{ version: 0n, title: "Dune", action: "update" }]);
        yield* db.insert(tables.pointers.live).values({ id, version: Option.none() });
        expect(yield* db.select().from(views.pointers.live.leaves.book)).toEqual([]);

        // A tombstone shows at the head, with its action.
        yield* db.insert(version).values({ id, version: 2n, action: "delete" });
        yield* db
          .insert(tables.levels.work.version)
          .values({ id, version: 2n, title: "Dune (1965)" });
        yield* db.insert(tables.levels.book.version).values({ id, version: 2n, pages: 412 });
        const head = yield* db.select({ action: views.leaves.book.action }).from(views.leaves.book);
        expect(head).toEqual([{ action: "delete" }]);
      }),
    ),
  );
});
