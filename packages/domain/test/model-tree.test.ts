import { describe, expect, it } from "@effect/vitest";
import * as Model from "@thomasfosterau/effect-domain/VersionTree";
import { Database, Dialect, Snapshot, sql, type Table } from "@thomasfosterau/effect-orm";
import { Annotation, Derive, References } from "@thomasfosterau/effect-orm-model";
import { Column } from "@thomasfosterau/effect-orm-pg";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expectTypeOf } from "vite-plus/test";
import { ModelTree, VersionTree } from "../src/index.ts";

interface Generated {
  readonly lowerOf: string;
}

const dbColumn = Annotation.dbColumnFor<"integer" | "text" | "uuid", Generated>();

const Work = {
  title: dbColumn(Schema.String, { column: "work_title", kind: "text", notNull: true }),
  slug: Schema.String,
};
const Book = {
  pages: dbColumn(Schema.Int.check(Schema.isGreaterThan(0)), {
    column: "pages",
    kind: "integer",
    notNull: false,
  }),
  sequelTo: dbColumn(Schema.String, {
    column: "sequel_to",
    kind: "uuid",
    notNull: false,
    references: { table: "node", column: "id", onDelete: "set null" },
  }),
  subjectId: dbColumn(Schema.String, {
    column: "subject_id",
    kind: "uuid",
    notNull: true,
    references: {
      table: "node",
      column: "id",
      typed: { column: "type", kind: "text", family: ["book"] },
    },
  }),
  format: dbColumn(Schema.String, { column: "book_format", kind: "text", notNull: true }),
  formatFolded: dbColumn(Schema.String, {
    column: "format_folded",
    kind: "text",
    notNull: true,
    generated: { lowerOf: "format" },
  }),
};
const Blurb = {
  blurb: dbColumn(Schema.String, { column: "blurb", kind: "text", notNull: false }),
};
const Film = {
  minutes: dbColumn(Schema.Int, { column: "minutes", kind: "integer", notNull: false }),
};

const works = Model.define(
  {
    work: { columns: Work },
    book: { parent: "work", leaf: Book, keyed: { name: "locale", columns: Blurb } },
    film: { parent: "work", leaf: Film, kind: "fact-scoped" },
  },
  { columnName: Annotation.columnName },
);

const references = References.make();
const tree = ModelTree.make(works, {
  builders: {
    integer: () => Column.integer(),
    text: () => Column.text(),
    uuid: () => Column.uuid(),
  },
  resolveReference: references.resolve,
  generate: ({ lowerOf }: Generated, column) => sql`lower(${column(lowerOf)})`,
});
const levels = {
  book: {
    constraints: (self: Table.AnyTable) => [
      ...Derive.checks(Book)(self),
      ...Derive.typedReferences(Book, { resolveReference: references.resolve })(self),
    ],
  },
};
const tables = VersionTree.tables(tree, { levels });
references.register(tables.root.identity);

const snapshotOf = (group: Parameters<typeof VersionTree.group>[0]) =>
  Snapshot.fromDatabase(Database.make("app", VersionTree.group(group)), Dialect.postgres);

describe("ModelTree", () => {
  it("derives the tables of the tree written by hand", () => {
    const byHand = VersionTree.define({
      work: { columns: { title: Column.text().named("work_title") } },
      book: {
        parent: "work",
        leaf: {
          pages: Column.integer().nullable(),
          sequelTo: Column.uuid()
            .named("sequel_to")
            .nullable()
            .references(() => tables.root.identity.id, { onDelete: "set null" }),
          subjectId: Column.uuid().named("subject_id"),
          subjectType: Column.text().named("subject_type"),
          format: Column.text().named("book_format"),
          formatFolded: Column.text()
            .named("format_folded")
            .generatedAlwaysAs(sql`lower(${sql.identifier("book_format")})`),
        },
        keyed: { name: "locale", columns: { blurb: Column.text().nullable() } },
      },
      film: {
        parent: "work",
        leaf: { minutes: Column.integer().nullable() },
        kind: "fact-scoped",
      },
    });
    expect(snapshotOf(tables)).toEqual(snapshotOf(VersionTree.tables(byHand, { levels })));
  });

  it("types the tables from the annotations", () => {
    expectTypeOf<Table.Select<typeof tables.levels.book.version>>().branded.toEqualTypeOf<{
      readonly id: string;
      readonly version: bigint;
      readonly pages: Option.Option<number>;
      readonly sequelTo: Option.Option<string>;
      readonly subjectId: string;
      readonly subjectType: string;
      readonly format: string;
      readonly formatFolded: string;
    }>();
    expectTypeOf<Table.Select<typeof tables.keyed.book>["blurb"]>().toEqualTypeOf<
      Option.Option<string>
    >();
    expectTypeOf(tree.leaves).toEqualTypeOf<ReadonlyArray<"book" | "film">>();
  });
});
