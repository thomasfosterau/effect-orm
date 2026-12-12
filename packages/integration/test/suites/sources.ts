/**
 * Sources besides tables and subqueries: `VALUES` lists (both dialects), and
 * Postgres's `generate_series` and `unnest`.
 */
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, Column, count, eq, gt, Query } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const sources = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("sources", () => {
    seeded("a VALUES list joins like a table", (db, s) =>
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
          .select({ title: s.posts.title, label: wanted.label, keep: wanted.keep })
          .from(s.posts)
          .innerJoin(wanted, eq(wanted.id, s.posts.id))
          .orderBy(asc(s.posts.id));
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
            { id: 1, note: null },
            { id: 2, note: "two" },
          ],
        );
        expect(yield* db.select().from(notes).orderBy(asc(notes.id))).toEqual([
          { id: 1, note: null },
          { id: 2, note: "two" },
        ]);
      }),
    );

    if (h.dialect.name === "sqlite") {
      seeded("a Postgres source throws when compiled for SQLite", (db, s) =>
        Effect.sync(() => {
          expect(() =>
            db
              .select()
              .from(s.posts)
              .crossJoin(Pg.Postgres.generateSeries("n", 1, 3))
              .toSQL(),
          ).toThrow("not supported on sqlite");
        }),
      );
    }

    if (h.dialect.name === "postgres") {
      const { Postgres } = Pg;

      seeded("generate_series counts, by a step (Postgres)", (db) =>
        Effect.gen(function* () {
          const n = Postgres.generateSeries("n", 1, 10, 3);
          const rows = yield* db.select({ value: n.value }).from(n);
          expectTypeOf(rows).toEqualTypeOf<ReadonlyArray<{ readonly value: number }>>();
          expect(rows.map((r) => r.value)).toEqual([1, 4, 7, 10]);
          const halves = Postgres.generateSeries("h", 0, 1, 0.5);
          expect((yield* db.select().from(halves)).map((r) => r.value)).toEqual([0, 0.5, 1]);
        }),
      );

      seeded("generate_series joined: posts per day of a range (Postgres)", (db, s) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(s.posts);
          const ids = Postgres.generateSeries("ids", 1, 7);
          const rows = yield* db
            .select({ id: ids.value, n: count(posts.id) })
            .from(ids)
            .leftJoin(posts, eq(posts.id, ids.value))
            .groupBy(ids.value)
            .orderBy(asc(ids.value));
          expect(rows.map((r) => r.n)).toEqual([1, 1, 1, 1, 1, 0, 0]);
        }),
      );

      seeded("unnest arrays side by side, with ordinality (Postgres)", (db, s) =>
        Effect.gen(function* () {
          const posts = Pg.Table.of(s.posts);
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
    }
  });
};
