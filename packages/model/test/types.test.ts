import { it } from "@effect/vitest";
import { Column, Relation, Table } from "@thomasfosterau/effect-orm";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf } from "vite-plus/test";
import { Annotation, Derive, References } from "../src/index.ts";

const dbColumn = Annotation.dbColumnFor<"integer" | "text">();

const Post = Schema.Struct({
  title: dbColumn(Schema.String, { column: "title", kind: "text", notNull: true }),
  views: dbColumn(Schema.Int, { column: "views", kind: "integer", notNull: true, default: 0 }),
  note: Schema.OptionFromNullOr(
    dbColumn(Schema.String, { column: "note", kind: "text", notNull: false }),
  ),
  authorId: Schema.optionalKey(
    dbColumn(Schema.Int, {
      column: "author_id",
      kind: "integer",
      notNull: true,
      references: { table: "authors", column: "id" },
    }),
  ),
  computed: Schema.String,
});

const references = References.make();
const authors = references.register(
  Table.make("authors", { id: Column.integer().primaryKey(), name: Column.text() }),
);
const columns = Derive.columnsWith(
  { integer: () => Column.integer(), text: () => Column.text() },
  { resolveReference: references.resolve },
);
const posts = Table.make(
  "posts",
  { id: Column.integer().autoIncrement(), ...columns(Post.fields) },
  Derive.checks(Post.fields),
);

describe("the types of a derived table", () => {
  it("types rows from the annotations", () => {
    expectTypeOf<Table.Select<typeof posts>>().branded.toEqualTypeOf<{
      readonly id: number;
      readonly title: string;
      readonly views: number;
      readonly note: Option.Option<string>;
      readonly authorId: number;
    }>();
  });

  it("keeps the columns of wrapped fields", () => {
    const { title } = Post.fields;
    const wrapped = Table.make(
      "wrapped",
      columns({
        optional: Schema.optional(title),
        nullOr: Schema.NullOr(title),
        undefinedOr: Schema.UndefinedOr(title),
        several: Schema.optionalKey(Schema.NullOr(title)),
        list: Schema.Array(title),
      }),
    );
    expectTypeOf<Table.Select<typeof wrapped>>().branded.toEqualTypeOf<{
      readonly optional: string;
      readonly nullOr: string;
      readonly undefinedOr: string;
      readonly several: string;
    }>();
  });

  it("requires on insert what has no default and can't be NULL", () => {
    expectTypeOf({ title: "a", authorId: 1 }).toExtend<Table.Insert<typeof posts>>();
    // @ts-expect-error authorId is NOT NULL
    const withoutAuthor: Table.Insert<typeof posts> = { title: "a" };
    // @ts-expect-error title is text
    const wrongTitle: Table.Insert<typeof posts> = { title: 1, authorId: 1 };
    expectTypeOf([withoutAuthor, wrongTitle]).toBeArray();
  });

  it("gives Relation the foreign key, once told its table", () => {
    const author = Relation.one(posts.authorId, { to: authors });
    expectTypeOf(author).toExtend<
      Relation.Relation<typeof posts, typeof authors, Table.Select<typeof authors>, "one">
    >();
  });

  it("adds the type of a typed reference, and keeps a generated column out of inserts", () => {
    const linkColumn = Annotation.dbColumnFor<"integer" | "text", { readonly lowerOf: string }>();
    const typed = { column: "type", kind: "text" } as const;
    const links = Table.make(
      "links",
      Derive.columnsWith(
        { integer: () => Column.integer(), text: () => Column.text() },
        { generate: ({ lowerOf }: { readonly lowerOf: string }, column) => column(lowerOf) },
      )({
        sourceId: linkColumn(Schema.Int, {
          column: "source_id",
          kind: "integer",
          notNull: true,
          references: { table: "node", column: "id", typed },
        }),
        holder: Schema.OptionFromNullOr(
          linkColumn(Schema.Int, {
            column: "held_by_id",
            kind: "integer",
            notNull: false,
            references: { table: "node", column: "id", typed },
          }),
        ),
        label: linkColumn(Schema.String, { column: "label", kind: "text", notNull: true }),
        folded: linkColumn(Schema.String, {
          column: "folded",
          kind: "text",
          notNull: true,
          generated: { lowerOf: "label" },
        }),
      }),
    );
    expectTypeOf<Table.Select<typeof links>>().branded.toEqualTypeOf<{
      readonly sourceId: number;
      readonly sourceType: string;
      readonly holder: Option.Option<number>;
      readonly holderType: Option.Option<string>;
      readonly label: string;
      readonly folded: string;
    }>();
    expectTypeOf<keyof Table.Insert<typeof links>>().toEqualTypeOf<
      "sourceId" | "sourceType" | "holder" | "holderType" | "label"
    >();
  });

  it("refuses a generated column the application hasn't described", () => {
    const meta = { column: "folded", kind: "text", notNull: true, generated: "x" } as const;
    // @ts-expect-error no type was given for `generated`
    dbColumn(Schema.String, meta);
  });

  it("refuses a kind the application doesn't have", () => {
    // @ts-expect-error "uuid" is not one of the kinds
    dbColumn(Schema.String, { column: "id", kind: "uuid", notNull: true });
  });

  it("requires an application's own table metadata", () => {
    const dbTable = Annotation.dbTableFor<Annotation.DbTable & { readonly level: "work" }>();
    const marked = dbTable({}, { name: "works", level: "work" });
    expectTypeOf<Annotation.DbTableOf<typeof marked>>().toEqualTypeOf<{
      readonly name: "works";
      readonly level: "work";
    }>();
    // @ts-expect-error no level
    dbTable({}, { name: "works" });
  });
});
