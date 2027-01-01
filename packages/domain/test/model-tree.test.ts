import { describe, expect, it } from "@effect/vitest";
import * as Model from "@thomasfosterau/effect-domain/VersionTree";
import { Database, Dialect, Snapshot, type Table } from "@thomasfosterau/effect-orm";
import { Annotation, Derive, References } from "@thomasfosterau/effect-orm-model";
import { Column } from "@thomasfosterau/effect-orm-pg";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expectTypeOf } from "vite-plus/test";
import { ModelTree, VersionTree } from "../src/index.ts";

const dbColumn = Annotation.dbColumnFor<"integer" | "text" | "uuid">();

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
});
const levels = { book: { constraints: Derive.checks(Book) } };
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
    }>();
    expectTypeOf<Table.Select<typeof tables.keyed.book>["blurb"]>().toEqualTypeOf<
      Option.Option<string>
    >();
    expectTypeOf(tree.leaves).toEqualTypeOf<ReadonlyArray<"book" | "film">>();
  });
});
