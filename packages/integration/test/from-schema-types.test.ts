/**
 * Type-level tests for tables made from Effect Schemas (`Table.fromSchema`,
 * `Pg.Table.fromSchema`, `Sqlite.Table.fromSchema`), checked by `vp check`.
 */
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Model from "effect/schema/Model";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { Column, Constraint, Relation, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

class User extends Schema.Class<User>("User")({
  id: Schema.Int,
  email: Schema.String.check(Schema.isMaxLength(320)),
  name: Schema.String,
  bio: Schema.OptionFromNullOr(Schema.String),
  admin: Schema.Boolean,
  role: Schema.Literals(["member", "owner"]),
  joinedAt: Schema.DateTimeUtc,
}) {}

const users = Table.fromSchema("users", User, {
  id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
  email: (columnBuilder) => columnBuilder.unique(),
  joinedAt: Column.timestamp().defaultSql("CURRENT_TIMESTAMP"),
});

const Post = Schema.Struct({
  id: Schema.Int,
  authorId: Schema.Int,
  title: Schema.String,
  tags: Schema.Array(Schema.String),
});

describe("Table.fromSchema", () => {
  it("types rows from the schema", () => {
    expectTypeOf<Table.Select<typeof users>>().toEqualTypeOf<{
      readonly id: number;
      readonly email: string;
      readonly name: string;
      readonly bio: Option.Option<string>;
      readonly admin: boolean;
      readonly role: "member" | "owner";
      readonly joinedAt: DateTime.Utc;
    }>();
    // a row is the domain type's fields
    expectTypeOf<Table.Select<typeof users>>().toExtend<Schema.Struct.Type<typeof User.fields>>();
  });

  it("makes defaulted, nullable and auto-increment columns optional on insert", () => {
    expectTypeOf<Table.Insert<typeof users>>().toEqualTypeOf<{
      readonly email: string;
      readonly name: string;
      readonly admin: boolean;
      readonly role: "member" | "owner";
      readonly id?: number;
      readonly bio?: string | Option.Option<string>;
      readonly joinedAt?: DateTime.Utc;
    }>();
  });

  it("needs no overrides when every field is portable", () => {
    const tags = Table.fromSchema("tags", Schema.Struct({ id: Schema.Int, label: Schema.String }));
    expectTypeOf<Table.Select<typeof tags>>().toEqualTypeOf<{
      readonly id: number;
      readonly label: string;
    }>();
  });

  it("requires an override for a field with no portable column", () => {
    // (wrapped: these calls would throw at run time)
    // @ts-expect-error tags (a string array) needs an override
    void (() => Table.fromSchema("posts", Post));
    void (() =>
      // @ts-expect-error still missing tags
      Table.fromSchema("posts", Post, { id: (columnBuilder) => columnBuilder.primaryKey() }));
    const posts = Table.fromSchema("posts", Post, {
      tags: Column.custom("text", Schema.fromJsonString(Schema.Array(Schema.String))),
    });
    expectTypeOf(posts.tags).toExtend<{ readonly table: "posts" }>();
  });

  it("refuses overrides that change the field's type", () => {
    Table.fromSchema("tags", Schema.Struct({ id: Schema.Int, label: Schema.String }), {
      // @ts-expect-error an integer column for a string field
      label: Column.integer(),
    });
    Table.fromSchema("tags", Schema.Struct({ id: Schema.Int, label: Schema.String }), {
      // @ts-expect-error a nullable column for a field that is never null
      label: (columnBuilder) => columnBuilder.nullable(),
    });
    // a nullable field may get a NOT NULL column
    Table.fromSchema("notes", Schema.Struct({ body: Schema.OptionFromNullOr(Schema.String) }), {
      body: Column.text(),
    });
  });

  it("refuses optional keys without an override", () => {
    void (() =>
      // @ts-expect-error an optional key has no column
      Table.fromSchema(
        "t",
        Schema.Struct({ id: Schema.Int, note: Schema.optionalKey(Schema.String) }),
      ));
  });

  it("takes constraints and references, so relations are typed", () => {
    const posts = Table.fromSchema(
      "posts",
      Post,
      {
        authorId: (columnBuilder) =>
          columnBuilder.references(() => users.id, { onDelete: "cascade" }),
        tags: Column.custom("text", Schema.fromJsonString(Schema.Array(Schema.String))),
      },
      (table) => [Constraint.primaryKey({ columns: [table.id] })],
    );
    const author = Relation.one(posts.authorId);
    // a foreign key is required on insert, like any NOT NULL column
    expectTypeOf<Table.Insert<typeof posts>["authorId"]>().toEqualTypeOf<number>();
    expectTypeOf(author).toExtend<
      Relation.Relation<any, typeof users, Table.Select<typeof users>, "one">
    >();
  });
});

describe("dialect fromSchema", () => {
  it("Pg stores arrays and structs as jsonb, and stamps the table", () => {
    const posts = Pg.Table.fromSchema("posts", Post, {
      id: (columnBuilder) => columnBuilder.primaryKey(),
    });
    expectTypeOf<Table.Select<typeof posts>["tags"]>().toEqualTypeOf<ReadonlyArray<string>>();
    expectTypeOf<Table.Dialects<typeof posts>>().toEqualTypeOf<"postgres">();
  });

  it("Sqlite stores arrays and structs as json", () => {
    const posts = Sqlite.Table.fromSchema("posts", Post);
    expectTypeOf<Table.Select<typeof posts>["tags"]>().toEqualTypeOf<ReadonlyArray<string>>();
    expectTypeOf<Table.Dialects<typeof posts>>().toEqualTypeOf<"sqlite">();
  });

  it("Pg takes Dates and bytes; SQLite takes bytes but not Dates", () => {
    const Blob = Schema.Struct({ at: Schema.Date, data: Schema.Uint8Array });
    Pg.Table.fromSchema("blobs", Blob);
    // @ts-expect-error SQLite has no column for a Date
    void (() => Sqlite.Table.fromSchema("blobs", Blob));
    Sqlite.Table.fromSchema("blobs", Blob, { at: Sqlite.Column.custom("INTEGER", Schema.Date) });
  });
});

describe("README example", () => {
  it("compiles", () => {
    const readme = Table.fromSchema(
      "readme_users",
      User,
      {
        id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
        joinedAt: Column.timestamp().defaultSql("CURRENT_TIMESTAMP"),
      },
      (table) => [Constraint.unique().on(table.email)],
    );
    expectTypeOf<keyof Table.Insert<typeof readme>>().toEqualTypeOf<
      "id" | "email" | "name" | "bio" | "admin" | "role" | "joinedAt"
    >();
  });
});

class Article extends Model.Class<Article>("Article")({
  id: Model.GeneratedByDb(Schema.Int),
  title: Schema.String,
  authorId: Schema.Int,
  secret: Model.Sensitive(Schema.String),
  createdAt: Model.DateTimeInsert,
}) {}

describe("Table.fromModel", () => {
  const articles = Table.fromModel("articles", Article, {
    id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    authorId: (columnBuilder) => columnBuilder.references(() => users.id),
  });

  it("types rows from the select variant", () => {
    expectTypeOf<Table.Select<typeof articles>>().toEqualTypeOf<{
      readonly id: number;
      readonly title: string;
      readonly authorId: number;
      readonly secret: string;
      readonly createdAt: DateTime.Utc;
    }>();
  });

  it("makes generated and app-defaulted fields optional on insert", () => {
    expectTypeOf<Table.Insert<typeof articles>>().toEqualTypeOf<{
      readonly title: string;
      readonly authorId: number;
      readonly secret: string;
      readonly id?: number;
      readonly createdAt?: DateTime.Utc;
    }>();
  });

  it("requires a database-generated field to say how", () => {
    // @ts-expect-error id is generated by the database: needs an override
    void (() => Table.fromModel("articles", Article));
    void (() =>
      // @ts-expect-error an override with no default
      Table.fromModel("articles", Article, { id: (columnBuilder) => columnBuilder.primaryKey() }));
    Table.fromModel("articles", Article, { id: (columnBuilder) => columnBuilder.defaultSql("1") });
  });

  it("keeps relations typed, and has dialect versions", () => {
    expectTypeOf(Relation.one(articles.authorId)).toExtend<
      Relation.Relation<any, typeof users, Table.Select<typeof users>, "one">
    >();
    const pg = Pg.Table.fromModel("articles", Article, {
      id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    });
    expectTypeOf<Table.Dialects<typeof pg>>().toEqualTypeOf<"postgres">();
  });
});

describe("README fromModel example", () => {
  it("compiles", () => {
    class ReadmeArticle extends Model.Class<ReadmeArticle>("ReadmeArticle")({
      id: Model.GeneratedByDb(Schema.Int),
      title: Schema.String,
      createdAt: Model.DateTimeInsert,
    }) {}
    const articles = Table.fromModel("readme_articles", ReadmeArticle, {
      id: (columnBuilder) => columnBuilder.primaryKey().autoIncrement(),
    });
    expectTypeOf<Table.Insert<typeof articles>>().toEqualTypeOf<{
      readonly title: string;
      readonly id?: number;
      readonly createdAt?: DateTime.Utc;
    }>();
  });
});

describe("sqlColumn and sqlTable annotations", () => {
  it("are typed on every schema", () => {
    Schema.String.annotate({ sqlColumn: { name: "display_name", type: "citext" } });
    Schema.Struct({ a: Schema.String }).annotate({ sqlTable: { naming: "snake_case" } });
    // @ts-expect-error a misspelt key
    Schema.String.annotate({ sqlColumn: { nme: "display_name" } });
    // @ts-expect-error only snake_case, or a function
    Schema.Struct({ a: Schema.String }).annotate({ sqlTable: { naming: "kebab" } });
  });
});
