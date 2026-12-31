/**
 * Composition with effect/sql: builder queries embedded in an SqlClient's
 * `sql` template (subquery, CTE, INSERT ... SELECT) and Effect fragments
 * interpolated into the ORM's `sql` expressions. The driver numbers every
 * placeholder, so parameters before and after the embedded part line up on
 * Postgres too.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import { asc, eq, gt, sql as ormSql } from "@thomasfosterau/effect-orm";
import { SqlNumber } from "@thomasfosterau/effect-orm/Expr";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const fragments = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("effect/sql fragments", () => {
    seeded("a select embeds in sql`…` with parameters before and after it", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const older = yield* db
          .select({ id: state.users.id })
          .from(state.users)
          .where(gt(state.users.age, 30))
          .toFragment();
        const rows = yield* sql<{ name: string }>`
          SELECT name FROM users
          WHERE name <> ${"Dee"} AND id IN (${older}) AND email LIKE ${"%@example.com"}
          ORDER BY name`;
        expect(rows).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("a select is a CTE, and the outer statement reads its columns", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const published = yield* db
          .select({ title: state.posts.title, views: state.posts.views })
          .from(state.posts)
          .where(eq(state.posts.status, "published"))
          .toFragment();
        const rows = yield* sql<{ title: string }>`
          WITH published AS (${published})
          SELECT title FROM published WHERE views >= ${30} ORDER BY title`;
        expect(rows.map((row) => row.title)).toEqual(["Effect", "SQL"]);
      }),
    );

    seeded("INSERT ... SELECT from a builder", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const source = yield* db
          .select({ authorId: state.users.id, title: state.users.name })
          .from(state.users)
          .where(eq(state.users.name, "Dee"))
          .toFragment();
        yield* sql`INSERT INTO posts (author_id, title) ${source}`;
        const titles = yield* db
          .select({ title: state.posts.title })
          .from(state.posts)
          .innerJoin(state.users, eq(state.users.id, state.posts.authorId))
          .where(eq(state.users.name, "Dee"));
        expect(titles).toEqual([{ title: "Dee" }]);
      }),
    );

    seeded("db.execute runs a raw statement and decodes its rows", (db, state) =>
      Effect.gen(function* () {
        const statement = ormSql`
          SELECT ${state.users.name} AS "name", count(*) AS "total"
          FROM "users" INNER JOIN "posts" ON ${eq(state.posts.authorId, state.users.id)}
          WHERE ${gt(state.posts.views, 10)} AND ${eq(state.users.name, "Ada")} GROUP BY ${state.users.name}`;
        const Row = Schema.Struct({ name: Schema.String, total: SqlNumber });
        expect(yield* db.execute(statement, Row)).toEqual([{ name: "Ada", total: 2 }]);
        const undecodable = yield* Effect.flip(
          db.execute(statement, Schema.Struct({ other: Schema.String })),
        );
        expect(undecodable._tag).toBe("DecodeError");
      }),
    );

    seeded("db.execute writes inside the current transaction", (db, state) =>
      Effect.gen(function* () {
        const rename = db.execute(
          ormSql`UPDATE "users" SET "name" = ${"Ada L."} WHERE ${eq(state.users.id, 1)}`,
        );
        const name = db
          .select({ name: state.users.name })
          .from(state.users)
          .where(eq(state.users.id, 1))
          .one();
        yield* Effect.flip(db.transaction(Effect.andThen(rename, Effect.fail("undo"))));
        expect(yield* name).toEqual({ name: "Ada" });
        expect(yield* rename).toBeUndefined();
        expect(yield* name).toEqual({ name: "Ada L." });
      }),
    );

    seeded("a mutation with returning embeds and runs", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const update = yield* db
          .update(state.users)
          .set({ age: 26 })
          .where(eq(state.users.name, "Bob"))
          .returning({ age: state.users.age })
          .toFragment();
        // Raw driver rows: a bigint under SafeIntegers.
        const rows = yield* sql<{ age: number | bigint }>`${update}`;
        expect(rows.map((row) => Number(row.age))).toEqual([26]);
      }),
    );

    seeded("parameters are encoded with their column's schema", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // `isAdmin` encodes `true` as 1 on SQLite, as true on Postgres.
        const admins = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(eq(state.users.isAdmin, true))
          .toFragment();
        const rows = yield* sql<{ name: string }>`${admins}`;
        expect(rows).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("an Effect fragment interpolates into the ORM's sql expression", (db, state) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* db
          .select({
            label: ormSql`${sql`upper(cast(${"x"} as text))`} || ${state.users.name} || ${"!"}`.as(
              Schema.String,
            ),
          })
          .from(state.users)
          .where(ormSql`${sql("email")} = ${"bob@example.com"}`.as(Schema.Boolean))
          .orderBy(asc(state.users.id));
        expect(rows).toEqual([{ label: "XBob!" }]);
      }),
    );
  });
};
