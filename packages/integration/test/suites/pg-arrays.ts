/**
 * Postgres arrays as values: `ARRAY[...]`, subscripts and slices, and the
 * array functions (`array_length`, `cardinality`, `array_position`...).
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { asc, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Column, Postgres } from "@thomasfosterau/effect-orm-pg";
import { type Harness, setup, test, plain } from "../harness.ts";

export const postgresArrays = (h: Harness) => {
  const lists = Table.make("lists", {
    id: Column.integer().primaryKey(),
    name: Column.text(),
    tags: Column.text().array(),
    scores: Column.integer().array().nullable(),
  });
  const app = Database.make("pgarrays", { lists });
  const seed = [
    { id: 1, name: "a", tags: ["x", "y", "z"], scores: [3, 1, 2] },
    { id: 2, name: "b", tags: [], scores: Option.none() },
  ];

  describe("postgres arrays", () => {
    test(h, "subscripts, slices and lengths", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(lists).values(seed);
        const rows = yield* db
          .select({
            first: Postgres.at(lists.tags, 1),
            past: Postgres.at(lists.tags, 9),
            middle: Postgres.slice(lists.tags, 2, 3),
            tail: Postgres.slice(lists.tags, 2),
            length: Postgres.arrayLength(lists.tags),
            count: Postgres.cardinality(lists.tags),
            score: Postgres.at(lists.scores, 1),
          })
          .from(lists)
          .orderBy(asc(lists.id));
        expectTypeOf(Array.getUnsafe(rows, 0)).toEqualTypeOf<{
          readonly first: Option.Option<string>;
          readonly past: Option.Option<string>;
          readonly middle: ReadonlyArray<string>;
          readonly tail: ReadonlyArray<string>;
          readonly length: Option.Option<number>;
          readonly count: number;
          readonly score: Option.Option<number>;
        }>();
        expect(plain(rows)).toEqual([
          {
            first: "x",
            past: null,
            middle: ["y", "z"],
            tail: ["y", "z"],
            length: 3,
            count: 3,
            score: 3,
          },
          { first: null, past: null, middle: [], tail: [], length: null, count: 0, score: null },
        ]);
      }),
    );

    test(h, "ARRAY[...] and the array functions", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(lists).values(seed);
        const row = yield* db
          .select({
            built: Postgres.array(lists.name, lists.name),
            position: Postgres.arrayPosition(lists.tags, "y"),
            missing: Postgres.arrayPosition(lists.tags, "q"),
            appended: Postgres.arrayAppend(lists.tags, "w"),
            prepended: Postgres.arrayPrepend("v", lists.tags),
            joined: Postgres.arrayCat(lists.tags, Postgres.array(lists.name)),
            removed: Postgres.arrayRemove(lists.tags, "y"),
            text: Postgres.arrayToString(lists.tags, ","),
          })
          .from(lists)
          .where(eq(lists.id, 1))
          .one();
        expectTypeOf(row.built).toEqualTypeOf<ReadonlyArray<string>>();
        expect(plain(row)).toEqual({
          built: ["a", "a"],
          position: 2,
          missing: null,
          appended: ["x", "y", "z", "w"],
          prepended: ["v", "x", "y", "z"],
          joined: ["x", "y", "z", "a"],
          removed: ["x", "z"],
          text: "x,y,z",
        });
        // Filter and update with them too.
        yield* db
          .update(lists)
          .set({ tags: Postgres.arrayAppend(lists.tags, "new") })
          .where(eq(Postgres.cardinality(lists.tags), 0));
        const oneResult = yield* db
          .select({ tags: lists.tags })
          .from(lists)
          .where(eq(lists.id, 2))
          .one();
        expect(oneResult.tags).toEqual(["new"]);
      }),
    );
  });
};
