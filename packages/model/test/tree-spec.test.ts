import { PgliteClient } from "@effect/sql-pglite";
import { Database, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator, VersionTree } from "@thomasfosterau/effect-orm-pg";
import { Resource } from "@thomasfosterau/effect-jsonapi";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { dbColumn, defineTree } from "../src/Annotation.ts";
import type { ColumnBuilders } from "../src/Derive.ts";
import { DerivationError } from "../src/Derive.ts";
import { defineResourceTree } from "../src/JsonApi.ts";
import { makeReferenceRegistry } from "../src/References.ts";
import { versionTreeSpec } from "../src/Tree.ts";

const builders = {
  text: () => Column.text(),
  integer: () => Column.integer(),
  uuid: () => Column.uuid(),
} satisfies ColumnBuilders<"text" | "integer" | "uuid">;

const references = makeReferenceRegistry();
const people = Table.make("people", { id: Column.uuid().primaryKey() });
references.register(people);

const BookResource = Resource.make("book", {
  attributes: {
    pages: dbColumn(Schema.NullOr(Schema.Finite), {
      column: "pages",
      pg: "integer",
      notNull: false,
    }),
    editorId: dbColumn(Schema.NullOr(Schema.String), {
      column: "editor_id",
      pg: "uuid",
      notNull: false,
      references: { table: "people", column: "id", onDelete: "set null" },
    }),
  },
});

const FilmResource = Resource.make("film", {
  attributes: {
    minutes: dbColumn(Schema.Finite, { column: "minutes", pg: "integer", notNull: true }),
  },
});

const model = defineResourceTree({
  work: {
    columns: { title: dbColumn(Schema.String, { column: "title", pg: "text", notNull: true }) },
  },
  book: {
    parent: "work",
    leaf: BookResource,
    keyed: {
      name: "locale",
      columns: { blurb: dbColumn(Schema.String, { column: "blurb", pg: "text", notNull: false }) },
    },
  },
  film: { parent: "work", leaf: FilmResource },
});

const spec = versionTreeSpec(model, {
  builders,
  resolveReference: references.resolve,
  levels: { work: { columns: { subtitle: Column.text().nullable() } } },
});
const tree = VersionTree.define(spec);
const tables = VersionTree.tables(tree, { root: {} });
const views = VersionTree.views(tree, tables);

describe("versionTreeSpec", () => {
  it("derives each level's columns and keeps the added ones", () => {
    expect(Object.keys(spec.work.columns)).toEqual(["title", "subtitle"]);
    expect(Object.keys(spec.book.leaf)).toEqual(["pages", "editorId"]);
    expect(spec.book.keyed.name).toBe("locale");
    expect(spec.book).toMatchObject({ parent: "work" });
    expect("parent" in spec.work).toBe(false);
    expect("leaf" in spec.work).toBe(false);
  });

  it("types the views' rows from the annotations", () => {
    type BookRow = Table.Select<typeof views.leaves.book>;
    expectTypeOf<BookRow["title"]>().toEqualTypeOf<string>();
    expectTypeOf<BookRow["subtitle"]>().toEqualTypeOf<string | null>();
    expectTypeOf<BookRow["pages"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Table.Select<typeof views.leaves.film>["minutes"]>().toEqualTypeOf<number>();
  });

  it("builds tables the migrator creates, with the derived foreign key", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const app = Database.make("app", people, VersionTree.group(tables, views));
        const plan = yield* Migrator.apply(app);
        const book = plan.statements.find((statement) =>
          statement.startsWith(`CREATE TABLE "book_version"`),
        );
        expect(book).toContain(`"editor_id" uuid`);
        expect(book).toContain(`REFERENCES "people"("id") ON DELETE SET NULL`);
        expect(plan.statements.some((s) => s.startsWith(`CREATE TABLE "book_locale"`))).toBe(true);
      }).pipe(Effect.provide(PgliteClient.layer())),
    ));

  it("passes a fact-scoped kind through", () => {
    const facts = defineTree({
      thing: {
        kind: "fact-scoped",
        columns: { label: dbColumn(Schema.String, { column: "label", pg: "text", notNull: true }) },
        leaf: {},
      },
    });
    expect(versionTreeSpec(facts, { builders }).thing).toMatchObject({ kind: "fact-scoped" });
  });

  it("refuses a level with several parents, and a column both derived and added", () => {
    const diamond = defineTree({
      root: {},
      a: { parent: "root", leaf: {} },
      b: { parent: "root", leaf: {} },
      c: { parent: ["a", "b"], leaf: {} },
    });
    expect(() => versionTreeSpec(diamond, { builders })).toThrow(/several parents/);
    expect(() =>
      versionTreeSpec(model, {
        builders,
        resolveReference: references.resolve,
        levels: { work: { columns: { title: Column.text() } } },
      }),
    ).toThrow(DerivationError);
  });
});
