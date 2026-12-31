/**
 * `MERGE` (Postgres 15+): `db.mergeInto(table).using(source, on)` with
 * `WHEN MATCHED`, `WHEN NOT MATCHED` and (Postgres 17+) `WHEN NOT MATCHED
 * BY SOURCE` clauses and `RETURNING`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import { and, asc, count, Dialect, eq, gt, isNotNull } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { type Harness, plain } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

/** The server's `server_version_num` (150000 for 15.0). */
const serverVersion = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ v: number | string }>(`SELECT current_setting('server_version_num')::int AS v`)
    .pipe(Effect.map((rows) => Number(Array.getUnsafe(rows, 0).v)));

export const merge = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("MERGE", () => {
    seeded("mergeInto renders MERGE on Postgres and throws on SQLite", (db, state) =>
      Effect.sync(() => {
        const samples = Pg.Table.of(state.samples);
        const users = Pg.Table.of(state.users);
        const query = db
          .mergeInto(samples)
          .using(users, eq(samples.int, users.id))
          .whenMatched(gt(users.id, 2))
          .delete()
          .whenMatched()
          .update({ text: users.name })
          .whenNotMatched()
          .insert({ int: users.id, text: users.name });
        expect(query.toSQL(Dialect.postgres).sql).toBe(
          `MERGE INTO "samples" USING "users" ON "samples"."int" = "users"."id"` +
            ` WHEN MATCHED AND "users"."id" > $1 THEN DELETE` +
            ` WHEN MATCHED THEN UPDATE SET "text" = "users"."name"` +
            ` WHEN NOT MATCHED THEN INSERT ("int", "text") VALUES ("users"."id", "users"."name")`,
        );
        expect(() => query.toSQL(Dialect.sqlite)).toThrow(
          "MERGE statements are not supported on sqlite",
        );
      }),
    );

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      seeded("MERGE updates matched rows and inserts unmatched ones (Postgres 15+)", (db, state) =>
        Effect.gen(function* () {
          if ((yield* serverVersion(db.sql)) < 150000) return;
          const samples = Pg.Table.of(state.samples);
          const users = Pg.Table.of(state.users);
          yield* db.insert(samples).values([
            { int: 1, text: "old" },
            { int: 3, text: "old" },
          ]);
          yield* (
            db
              .mergeInto(samples)
              .using(users, eq(samples.int, users.id))
              .whenMatched()
              .update({ text: users.name })
              // Only users with an age: Cy (3) has none, but is matched.
              .whenNotMatched(isNotNull(users.age))
              .insert({ int: users.id, text: users.name })
          );
          const rows = yield* db
            .select({ int: samples.int, text: samples.text })
            .from(samples)
            .orderBy(asc(samples.int));
          expect(plain(rows)).toEqual([
            { int: 1, text: "Ada" },
            { int: 2, text: "Bob" },
            { int: 3, text: "Cy" },
            { int: 4, text: "Dee" },
          ]);
        }),
      );

      seeded(
        "MERGE tries WHEN clauses in order, and reads a subquery (Postgres 15+)",
        (db, state) =>
          Effect.gen(function* () {
            if ((yield* serverVersion(db.sql)) < 150000) return;
            const posts = Pg.Table.of(state.posts);
            const users = Pg.Table.of(state.users);
            // Authors of more than one post: only Ada (1).
            const prolific = db
              .select({ id: users.id })
              .from(users)
              .innerJoin(posts, eq(posts.authorId, users.id))
              .groupBy(users.id)
              .having(gt(count(), 1))
              .as("prolific");
            yield* db
              .mergeInto(posts)
              .using(prolific, eq(posts.authorId, prolific.id))
              .whenMatched(eq(posts.status, "draft"))
              .delete()
              .whenMatched()
              .update({ reviewerId: prolific.id })
              .whenNotMatched()
              .doNothing();
            const rows = yield* db
              .select({ id: posts.id, reviewer: posts.reviewerId })
              .from(posts)
              .orderBy(asc(posts.id));
            // Ada's draft (2) is gone; her other posts are reviewed by her.
            expect(plain(rows)).toEqual([
              { id: 1, reviewer: 1 },
              { id: 3, reviewer: null },
              { id: 4, reviewer: null },
              { id: 5, reviewer: 1 },
            ]);
          }),
      );

      seeded(
        "MERGE ... NOT MATCHED BY SOURCE with RETURNING merge_action() (Postgres 17+)",
        (db, state) =>
          Effect.gen(function* () {
            if ((yield* serverVersion(db.sql)) < 170000) return;
            const samples = Pg.Table.of(state.samples);
            const users = Pg.Table.of(state.users);
            yield* db.insert(samples).values([
              { int: 1, text: "old" },
              { int: 99, text: "old" },
            ]);
            const rows = yield* db
              .mergeInto(samples)
              .using(users, eq(samples.int, users.id))
              .whenMatched()
              .update({ text: users.name })
              .whenNotMatched(and(gt(users.id, 1), isNotNull(users.age)))
              .insert({ int: users.id, text: users.name })
              .whenNotMatchedBySource()
              .update({ text: "gone" })
              .returning({
                int: samples.int,
                text: samples.text,
                action: Pg.Postgres.mergeAction(),
              });
            expect(
              Array.sort(
                rows,
                Order.mapInput(Order.Number, (result: (typeof rows)[number]) =>
                  Option.getOrElse(result.int, () => 0),
                ),
              ),
            ).toEqual([
              { int: Option.some(1), text: Option.some("Ada"), action: "UPDATE" },
              { int: Option.some(2), text: Option.some("Bob"), action: "INSERT" },
              { int: Option.some(4), text: Option.some("Dee"), action: "INSERT" },
              { int: Option.some(99), text: Option.some("gone"), action: "UPDATE" },
            ]);
            const deleted = yield* db
              .mergeInto(samples)
              .using(users, eq(samples.int, users.id))
              .whenNotMatchedBySource()
              .delete()
              .returning();
            expect(plain(deleted.map((result) => result.int))).toEqual([99]);
          }),
      );
    });
  });
};
