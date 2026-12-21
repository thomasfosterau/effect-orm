import * as Schema from "effect/Schema";
import { Database, Table } from "@thomasfosterau/effect-orm";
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
/** The type `PostMeta` decodes to. */
export type PostMeta = typeof PostMeta.Type;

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

export const app = Database.make("app", { users, posts });

/** A second database, to check that clients keep their tables apart. */
export const events = Table.make("events", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  at: Column.timestamp().defaultFn(Column.now),
});

export const analytics = Database.make("analytics", { events });
