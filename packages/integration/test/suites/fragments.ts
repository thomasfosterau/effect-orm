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
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const fragments = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("effect/sql fragments", () => {
    seeded("a select embeds in sql`…` with parameters before and after it", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const older = yield* db
          .select({ id: s.users.id })
          .from(s.users)
          .where(gt(s.users.age, 30))
          .toFragment();
        const rows = yield* sql<{ name: string }>`
          SELECT name FROM users
          WHERE name <> ${"Dee"} AND id IN (${older}) AND email LIKE ${"%@example.com"}
          ORDER BY name`;
        expect(rows).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("a select is a CTE, and the outer statement reads its columns", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const published = yield* db
          .select({ title: s.posts.title, views: s.posts.views })
          .from(s.posts)
          .where(eq(s.posts.status, "published"))
          .toFragment();
        const rows = yield* sql<{ title: string }>`
          WITH published AS (${published})
          SELECT title FROM published WHERE views >= ${30} ORDER BY title`;
        expect(rows.map((r) => r.title)).toEqual(["Effect", "SQL"]);
      }),
    );

    seeded("INSERT ... SELECT from a builder", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const source = yield* db
          .select({ authorId: s.users.id, title: s.users.name })
          .from(s.users)
          .where(eq(s.users.name, "Dee"))
          .toFragment();
        yield* sql`INSERT INTO posts (author_id, title) ${source}`;
        const titles = yield* db
          .select({ title: s.posts.title })
          .from(s.posts)
          .innerJoin(s.users, eq(s.users.id, s.posts.authorId))
          .where(eq(s.users.name, "Dee"));
        expect(titles).toEqual([{ title: "Dee" }]);
      }),
    );

    seeded("a mutation with returning embeds and runs", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const update = yield* db
          .update(s.users)
          .set({ age: 26 })
          .where(eq(s.users.name, "Bob"))
          .returning({ age: s.users.age })
          .toFragment();
        // Raw driver rows: with SQLite safeIntegers, integers come back as bigint.
        const rows = yield* sql<{ age: number | bigint }>`${update}`;
        expect(rows.map((r) => Number(r.age))).toEqual([26]);
      }),
    );

    seeded("parameters are encoded with their column's schema", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // `isAdmin` encodes `true` as 1 on SQLite, as true on Postgres.
        const admins = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(eq(s.users.isAdmin, true))
          .toFragment();
        const rows = yield* sql<{ name: string }>`${admins}`;
        expect(rows).toEqual([{ name: "Ada" }]);
      }),
    );

    seeded("an Effect fragment interpolates into the ORM's sql expression", (db, s) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* db
          .select({
            label: ormSql`${sql`upper(cast(${"x"} as text))`} || ${s.users.name} || ${"!"}`.as(
              Schema.String,
            ),
          })
          .from(s.users)
          .where(ormSql`${sql("email")} = ${"bob@example.com"}`.as(Schema.Boolean))
          .orderBy(asc(s.users.id));
        expect(rows).toEqual([{ label: "XBob!" }]);
      }),
    );
  });
};
