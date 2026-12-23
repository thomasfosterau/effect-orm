import { plain } from "./plain.ts";
import { PgliteClient } from "@effect/sql-pglite";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Database, sql, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import { VersionChain, VersionTree } from "../src/index.ts";

// A fact-scoped level between a branch root and its leaves: each of its
// columns lives in a fact table keyed `(id, version)`.
const tree = VersionTree.define({
  work: { columns: { title: Column.text() } },
  manifestation: {
    parent: "work",
    kind: "fact-scoped",
    columns: { isbn: Column.text(), publisher: Column.text().nullable().named("publisher_name") },
  },
  book: { parent: "manifestation", leaf: { pages: Column.integer().nullable() } },
  ebook: { parent: "manifestation", leaf: {} },
});
const tables = VersionTree.tables(tree, { root: { pointers: ["live"] } });
const views = VersionTree.views(tree, tables, {
  pointers: { live: ["book"] },
  branches: {
    manifestation: {
      project: (_leaf, columns) => ({
        label: sql`coalesce(${columns["isbn"]}, ${columns["title"]})`.as(Schema.String),
      }),
    },
  },
});
const app = Database.make("facts", VersionTree.group(tables, views));

class Db extends Client.Service<Db>()("test/FactsDb", [app]) {}
const chain = VersionChain.make({ tree, tables, client: Db });

const run = <A, E>(effect: Effect.Effect<A, E, Db>) =>
  Effect.gen(function* () {
    yield* Migrator.apply(app);
    return yield* effect;
  }).pipe(Effect.provide(Db.layerFromEnv.pipe(Layer.provideMerge(PgliteClient.layer()))));

describe("VersionTree fact-scoped levels", () => {
  it("keeps the level's columns in fact tables, and its version table as a spine", () => {
    expect(Record.keys(Table.getColumns(tables.levels.manifestation.version))).toEqual([
      "id",
      "version",
    ]);
    expect(Table.getName(tables.facts.manifestation.isbn)).toBe("manifestation_isbn");
    expect(Table.getName(tables.facts.manifestation.publisher)).toBe(
      "manifestation_publisher_name",
    );
    expect(Record.keys(Table.getColumns(tables.facts.manifestation.isbn))).toEqual([
      "id",
      "version",
      "isbn",
    ]);
    expect(tables.facts.book).toEqual({});
    expect(Record.keys(Table.getColumns(views.leaves.book))).toEqual([
      "id",
      "version",
      "action",
      "title",
      "isbn",
      "publisher",
      "pages",
      "timestamp",
      "createdAt",
    ]);
  });

  it("refuses a fact-scoped level with no columns", () => {
    expect(() =>
      VersionTree.define({
        a: { kind: "fact-scoped" },
        b: { parent: "a", leaf: {} },
      }),
    ).toThrow(/no columns/);
  });

  it.effect("writes a fact only where it holds a value, and reads its absence as NULL", () =>
    run(
      Effect.gen(function* () {
        const { id } = yield* chain.book.create({
          state: { title: "Dune", isbn: "978-0441013593", pages: 412 },
          actor: Option.some("ada"),
        });
        yield* chain.book.update({ id, patch: { publisher: "Ace" }, actor: Option.some("ada") });
        yield* chain.book.update({ id, patch: { isbn: Option.none() }, actor: Option.some("ada") });

        const v0 = yield* chain.book.getVersion(id, 0n);
        // A fact reads as nullable even when its column is NOT NULL.
        expectTypeOf(v0.state.isbn).toEqualTypeOf<Option.Option<string>>();
        expectTypeOf(v0.state.pages).toEqualTypeOf<Option.Option<number>>();
        expect(plain(v0.state)).toEqual({
          title: "Dune",
          isbn: "978-0441013593",
          publisher: null,
          pages: 412,
        });
        const head = yield* chain.book.load(id);
        expect(plain(Option.map(head, ({ version, state }) => ({ version, state })))).toEqual({
          version: 2n,
          state: { title: "Dune", isbn: null, publisher: "Ace", pages: 412 },
        });

        const db = yield* Db;
        // One row per version that holds the fact, none where it was cleared.
        const isbns = yield* db
          .select({ version: tables.facts.manifestation.isbn.version })
          .from(tables.facts.manifestation.isbn);
        expect(isbns.map(({ version }) => version)).toEqual([0n, 1n]);

        const books = yield* db
          .select({
            version: views.leaves.book.version,
            isbn: views.leaves.book.isbn,
            publisher: views.leaves.book.publisher,
          })
          .from(views.leaves.book);
        expect(plain(books)).toEqual([{ version: 2n, isbn: null, publisher: "Ace" }]);

        const branch = yield* db
          .select({
            type: views.branches.manifestation.type,
            label: views.branches.manifestation.label,
          })
          .from(views.branches.manifestation);
        expect(plain(branch)).toEqual([{ type: "book", label: "Dune" }]);

        yield* chain.book.setPointer({
          pointer: "live",
          id,
          version: Option.some(0n),
          actor: Option.some("ada"),
        });
        const live = yield* db
          .select({ isbn: views.pointers.live.leaves.book.isbn })
          .from(views.pointers.live.leaves.book);
        expect(plain(live)).toEqual([{ isbn: "978-0441013593" }]);

        // Restoring version 0 brings its facts back.
        yield* chain.book.restoreVersion(id, 0n, { actor: Option.some("ada") });
        const restored = yield* chain.book.load(id);
        expect(Option.flatMap(restored, ({ state }) => state.isbn)).toEqual(
          Option.some("978-0441013593"),
        );
      }),
    ),
  );
});
