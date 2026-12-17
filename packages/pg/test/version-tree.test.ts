import { plain } from "./plain.ts";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, sql, Table, View } from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema, VersionTree } from "../src/index.ts";
import * as R from "effect/Record";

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
        search: sql`to_tsvector('simple', coalesce(${columns["title"] ?? sql`NULL`}, ''))`.as(
          Schema.String,
        ),
      }),
    },
  },
});

const app = Database.make("app", catalogue, VersionTree.group(tables, views));

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(PgliteClient.layer()));

const id = "6d4a8a5c-0b0e-4f5a-9b67-1f6f0f0c1d2e";
const other = "7e5b9b6d-1c1f-4a6b-8c78-2a7a1a1d2e3f";

describe("VersionTree", () => {
  it("names every table and view canonically", () => {
    expect(Table.getName(tables.root.identity)).toBe("node");
    expect(Table.getName(tables.root.version)).toBe("node_version");
    expect(Table.getName(tables.levels.book.version)).toBe("book_version");
    expect(Table.getName(tables.keyed.book)).toBe("book_locale");
    expect(Table.getName(tables.pointers.live)).toBe("live_pointer");
    expect(R.keys(Table.getColumns(views.leaves.book))).toEqual([
      "id",
      "version",
      "action",
      "slug",
      "title",
      "pages",
      "timestamp",
      "createdAt",
    ]);
    expect(R.keys(Table.getColumns(views.branches.work))).toEqual([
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
    ).toThrow(/reserved|chain's own/);
    expect(() => VersionTree.define({ a: {} })).toThrow(/no leaf below/);
    expect(() =>
      VersionTree.define({
        a: { columns: { title: Column.text() } },
        b: { parent: "a", leaf: { title: Column.text() } },
      }),
    ).toThrow(/collides/);
  });

  it.effect("migrates, and its views fail closed at the head", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const { identity, version } = tables.root;
        yield* db.insert(identity).values({ id, type: "book", slug: "dune" });
        yield* db.insert(tables.levels.work.stable).values({ id, type: "book" });
        yield* db.insert(tables.levels.book.stable).values({ id, type: "book" });
        yield* Effect.forEach(
          [
            [0n, "create", "Dune", 412],
            [1n, "update", "Dune (1965)", 412],
          ] as const,
          ([v, action, title, pages]) =>
            Effect.all(
              [
                db.insert(version).values({ id, version: v, action, actor: "ada" }),
                db.insert(tables.levels.work.version).values({ id, version: v, title }),
                db.insert(tables.levels.book.version).values({ id, version: v, pages }),
              ],
              { concurrency: 1, discard: true },
            ),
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
            books.map(({ id: bookId, version: ver, action, title, pages, slug }) => ({
              id: bookId,
              version: ver,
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
