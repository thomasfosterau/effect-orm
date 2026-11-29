import * as Schema from "effect/Schema";
import { Orm, Table } from "@effect-orm/core";
import { Column } from "../src/index.ts";

export const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().unique(),
  isAdmin: Column.boolean().default(false),
  bio: Column.text().nullable(),
  createdAt: Column.timestamp().named("created_at").defaultSql(Column.nowMillis),
});

export const PostMeta = Schema.Struct({
  tags: Schema.Array(Schema.String),
  featured: Schema.optionalKey(Schema.Boolean),
});

export const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer()
    .named("author_id")
    .references(() => users.id),
  title: Column.text(),
  status: Column.literals(["draft", "published"]).default("draft"),
  views: Column.integer().default(0),
  meta: Column.json(PostMeta).default({ tags: [] }),
  reviewerId: Column.integer()
    .named("reviewer_id")
    .nullable()
    .references(() => users.id),
});

export const makeDb = Orm.make(
  { users, posts },
  {
    users: (r) => ({
      posts: r.many("posts", { from: "id", to: "authorId" }),
      reviews: r.many("posts", { from: "id", to: "reviewerId" }),
    }),
    posts: (r) => ({
      author: r.one("users", { from: "authorId", to: "id" }),
      reviewer: r.one("users", { from: "reviewerId", to: "id" }),
    }),
  },
);
