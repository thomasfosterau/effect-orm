/**
 * Table and view metadata, and helpers written against any select query:
 * what an app's generic sort, filter and paging layer is built from.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  asc,
  Constraint,
  desc,
  Dialect,
  eq,
  type Expr,
  ne,
  Query,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column } from "../src/index.ts";
import { posts, users } from "./schema.ts";
import { run } from "./setup.ts";
import * as Record from "effect/Record";

const published = View.make("published", (queryBuilders) =>
  queryBuilders
    .select({ id: posts.id, title: posts.title, author: users.name })
    .from(posts)
    .innerJoin(users, eq(posts.authorId, users.id))
    .where(eq(posts.status, "published")),
);

class UnknownSortKey extends Schema.TaggedError<UnknownSortKey>("sqlite-test/UnknownSortKey")(
  "UnknownSortKey",
  { key: Schema.String },
) {}

/** A JSON:API-style sort: `-title` is descending, keys are property names. */
const sortBy = <Q extends Query.AnySelect>(
  query: Q,
  table: Table.AnyTable,
  sort: ReadonlyArray<string>,
): Q => {
  const columns: globalThis.Record<string, Expr.AnyExpr> = Table.getColumns(table);
  return sort.reduce((accumulated, key) => {
    const column = columns[key.replace(/^-/, "")];
    if (column === undefined) throw new UnknownSortKey({ key });
    return accumulated.orderBy(key.startsWith("-") ? desc(column) : asc(column));
  }, query);
};

const page = <Q extends Query.AnySelect>(query: Q, number: number, size: number): Q =>
  query.limit(size).offset(number * size);

describe("introspection", () => {
  it("getColumns and getName read tables, aliases and views", () => {
    const author = Table.alias(users, "author");
    expect(Record.keys(Table.getColumns(users))).toEqual([
      "id",
      "name",
      "email",
      "isAdmin",
      "bio",
      "createdAt",
    ]);
    expect(Table.getColumns(users).createdAt.name).toBe("created_at");
    expect(Table.getName(author)).toBe("users");
    expect(Table.getColumns(author).id.table).toBe("author");
    expect(Record.keys(Table.getColumns(published))).toEqual(["id", "title", "author"]);
    expectTypeOf(Table.getColumns(published).author).toExtend<Expr.Expr<string, "published">>();
  });

  it("getConfig lists keys, unique columns and foreign keys, column-level and table-level", () => {
    const config = Table.getConfig(posts);
    expect(config.sqlName).toBe("posts");
    expect(config.primaryKey.map((anyColumn) => anyColumn.key)).toEqual(["id"]);
    expect(
      Table.getConfig(users).uniques.map((unique) => unique.columns.map((column) => column.key)),
    ).toEqual([["email"]]);
    expect(
      config.foreignKeys.map((fk) => [
        fk.columns.map((column) => column.name),
        fk.foreignColumns.map((foreignColumn) => `${foreignColumn.table}.${foreignColumn.name}`),
      ]),
    ).toEqual([
      [["author_id"], ["users.id"]],
      [["reviewer_id"], ["users.id"]],
    ]);

    const follows = Table.make(
      "follows",
      {
        followerId: Column.integer().named("follower_id"),
        followeeId: Column.integer().named("followee_id"),
        rank: Column.integer().nullable(),
      },
      (table) => [
        Constraint.primaryKey({ columns: [table.followerId, table.followeeId] }),
        Constraint.unique("follows_rank").on(table.followerId, table.rank).nullsNotDistinct(),
        Constraint.foreignKey({
          columns: [table.followeeId],
          foreignColumns: [users.id],
          onDelete: "cascade",
        }),
        Constraint.check("no_self_follow", ne(table.followerId, table.followeeId)),
      ],
    );
    const tableConfig = Table.getConfig(follows);
    expect(tableConfig.primaryKey.map((anyColumn) => anyColumn.key)).toEqual([
      "followerId",
      "followeeId",
    ]);
    expect(tableConfig.uniques).toEqual([
      {
        name: Option.some("follows_rank"),
        columns: [follows.followerId, follows.rank],
        nullsNotDistinct: true,
      },
    ]);
    expect(
      tableConfig.foreignKeys.map((fk) => [Array.getUnsafe(fk.columns, 0).key, fk.onDelete]),
    ).toEqual([["followeeId", Option.some("cascade")]]);
    expect(tableConfig.checks.map((check) => check.name)).toEqual(["no_self_follow"]);
  });

  it("View.getConfig gives the view's query and the tables it reads", () => {
    const config = View.getConfig(published);
    expect(config.name).toBe("published");
    expect(config.sources).toEqual(["posts", "users"]);
    expect(config.sql(Dialect.sqlite)).toContain(`WHERE "posts"."status" = 'published'`);
    expect(View.isView(published)).toBe(true);
    expect(View.isView(users)).toBe(false);
  });

  it.effect("generic helpers keep the query's row type and run", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.insert(users).values([
          { name: "Bea", email: "b@x.io" },
          { name: "Ada", email: "a@x.io" },
          { name: "Cy", email: "c@x.io" },
        ]);
        const query = page(
          sortBy(db.select({ name: users.name }).from(users), users, ["-name"]),
          1,
          2,
        );
        expectTypeOf<Query.Row<typeof query>>().toEqualTypeOf<{ readonly name: string }>();
        expectTypeOf<Query.Sources<typeof query>>().toEqualTypeOf<"users">();
        const rows = yield* query;
        expect(rows).toEqual([{ name: "Ada" }]);
        expect(query.toSQL().sql).toBe(
          `SELECT "users"."name" AS "c0" FROM "users" ORDER BY "users"."name" DESC LIMIT ? OFFSET ?`,
        );
      }),
    ),
  );
});
