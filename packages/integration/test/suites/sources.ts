/**
 * Sources besides tables and subqueries: `VALUES` lists (both dialects), and
 * Postgres's `generate_series`, `unnest`, `ROWS FROM` and `TABLESAMPLE`.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, Column, count, eq, gt, Query, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import { type Harness, plain } from "../harness.ts";
import { fixture } from "../schema.ts";

export const sources = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("sources", () => {
    seeded("a VALUES list joins like a table", (db, state) =>
      Effect.gen(function* () {
        const wanted = Query.values(
          "wanted",
          { id: Column.integer(), label: Column.text(), keep: Column.boolean() },
          [
            { id: 1, label: "first", keep: true },
            { id: 3, label: "third", keep: false },
          ],
        );
        const rows = yield* db
          .select({ title: state.posts.title, label: wanted.label, keep: wanted.keep })
          .from(state.posts)
          .innerJoin(wanted, eq(wanted.id, state.posts.id))
          .orderBy(asc(state.posts.id));
        expectTypeOf(rows).toEqualTypeOf<
          ReadonlyArray<{ readonly title: string; readonly label: string; readonly keep: boolean }>
        >();
        expect(rows).toEqual([
          { title: "Effect", label: "first", keep: true },
          { title: "Hello world", label: "third", keep: false },
        ]);
        // Selected from on its own, whole.
        const all = yield* db.select().from(wanted).where(gt(wanted.id, 1));
        expect(all).toEqual([{ id: 3, label: "third", keep: false }]);
        expect(() => Query.values("none", { id: Column.integer() }, [])).toThrow("needs a row");
        // A NULL-able column takes NULL.
        const notes = Query.values(
          "notes",
          { id: Column.integer(), note: Column.text().nullable() },
          [
            { id: 1, note: Option.none() },
            { id: 2, note: Option.some("two") },
          ],
        );
        expect(yield* db.select().from(notes).orderBy(asc(notes.id))).toEqual([
          { id: 1, note: Option.none() },
          { id: 2, note: Option.some("two") },
        ]);
      }),
    );

    describe.runIf(h.dialect.name === "sqlite")("on SQLite", () => {
      seeded("a Postgres source throws when compiled for SQLite", (db, state) =>
        Effect.sync(() => {
          expect(() =>
            db
              .select()
              .from(state.posts)
              .crossJoin(Pg.Postgres.generateSeries("n", 1, 3))
              .toSQL(),
          ).toThrow("not supported on sqlite");
        }),
      );
    });

    describe.runIf(h.dialect.name === "postgres")("on Postgres", () => {
      const { Postgres } = Pg;

      seeded("generate_series counts, by a step (Postgres)", (db) =>
        Effect.gen(function* () {
          const derived = Postgres.generateSeries("n", 1, 10, 3);
          const rows = yield* db.select({ value: derived.value }).from(derived);
          expectTypeOf(rows).toEqualTypeOf<ReadonlyArray<{ readonly value: number }>>();
          expect(rows.map((row) => row.value)).toEqual([1, 4, 7, 10]);
          const halves = Postgres.generateSeries("h", 0, 1, 0.5);
          expect((yield* db.select().from(halves)).map((result) => result.value)).toEqual([
            0, 0.5, 1,
          ]);
        }),
      );

      seeded("generate_series joined: posts per day of a range (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const ids = Postgres.generateSeries("ids", 1, 7);
          const rows = yield* db
            .select({ id: ids.value, n: count(posts.id) })
            .from(ids)
            .leftJoin(posts, eq(posts.id, ids.value))
            .groupBy(ids.value)
            .orderBy(asc(ids.value));
          expect(rows.map((row) => row.n)).toEqual([1, 1, 1, 1, 1, 0, 0]);
        }),
      );

      seeded("unnest arrays side by side, with ordinality (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const picks = Postgres.unnest(
            "picks",
            { id: Pg.Column.integer(), label: Pg.Column.text() },
            { id: [5, 1], label: ["fifth", "first"] },
            { ordinality: "n" },
          );
          const rows = yield* db
            .select({ title: posts.title, label: picks.label, n: picks.n })
            .from(picks)
            .innerJoin(posts, eq(posts.id, picks.id))
            .orderBy(asc(picks.n));
          expectTypeOf(rows).toEqualTypeOf<
            ReadonlyArray<{ readonly title: string; readonly label: string; readonly n: number }>
          >();
          expect(rows).toEqual([
            { title: "SQL", label: "fifth", n: 1 },
            { title: "Effect", label: "first", n: 2 },
          ]);
        }),
      );

      seeded("ROWS FROM zips set-returning functions, padding with NULLs (Postgres)", (db) =>
        Effect.gen(function* () {
          const zipped = Postgres.rowsFrom(
            "z",
            [
              Postgres.generateSeries("s", 10, 12),
              Postgres.unnest("u", { label: Pg.Column.text() }, { label: ["a", "b"] }),
            ],
            { ordinality: "n" },
          );
          const rows = yield* db
            .select({ n: zipped.n, value: zipped.value, label: zipped.label })
            .from(zipped)
            .orderBy(asc(zipped.n));
          expectTypeOf(rows).toEqualTypeOf<
            ReadonlyArray<{
              readonly n: number;
              readonly value: Option.Option<number>;
              readonly label: Option.Option<string>;
            }>
          >();
          expect(plain(rows)).toEqual([
            { n: 1, value: 10, label: "a" },
            { n: 2, value: 11, label: "b" },
            { n: 3, value: 12, label: null },
          ]);
          expect(() =>
            Postgres.rowsFrom("bad", [
              Postgres.generateSeries("a", 1, 2),
              Postgres.generateSeries("b", 1, 2),
            ]),
          ).toThrow('two sources have a column "value"');
        }),
      );

      seeded("TABLESAMPLE reads a sample of a table's rows (Postgres)", (db, state) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(state.posts);
          const users = Pg.Table.of(state.users);
          const all = Postgres.tableSample(posts, "bernoulli", 100, { repeatable: 7 });
          const none = Postgres.tableSample(posts, "system", 0);
          expect(db.select({ id: all.id }).from(all).toSQL().sql).toContain(
            `FROM "posts" TABLESAMPLE BERNOULLI ($1) REPEATABLE ($2)`,
          );
          const rows = yield* db
            .select({ title: all.title, author: users.name })
            .from(all)
            .innerJoin(users, eq(users.id, all.authorId))
            .where(gt(all.views, 20))
            .orderBy(asc(all.id));
          expect(rows).toEqual([
            { title: "Effect", author: "Ada" },
            { title: "Prisma", author: "Cy" },
            { title: "SQL", author: "Ada" },
          ]);
          expect(yield* db.select({ n: count() }).from(none).one()).toEqual({ n: 0 });
          // A sample of an alias keeps the alias.
          const p2 = Postgres.tableSample(Table.alias(posts, "p2"), "bernoulli", 100);
          const joined = yield* db
            .select({ n: count() })
            .from(posts)
            .innerJoin(p2, eq(p2.id, posts.id))
            .one();
          expect(joined.n).toBe(5);
        }),
      );
    });
  });
};
