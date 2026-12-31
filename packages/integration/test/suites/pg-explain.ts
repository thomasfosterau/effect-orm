/**
 * `EXPLAIN` with a typed plan (`Explain.explain`).
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";
import { Database, eq, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Explain } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test, plain } from "../harness.ts";

export const postgresExplain = (h: Harness) => {
  const posts = Table.make("posts", {
    id: Column.integer().primaryKey(),
    author: Column.integer(),
    title: Column.text(),
  });
  const byAuthor = Index.make("posts_by_author", posts, [posts.author]);
  const app = Database.make("pgexplain", { posts, byAuthor });

  describe("postgres explain", () => {
    test(h, "plans a built query, and analyze reports actual rows", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(
          `INSERT INTO posts SELECT i, i % 500, 'post ' || i FROM generate_series(1, 5000) AS i`,
        );
        yield* rawQuery(`ANALYZE posts`);

        const query = db.select({ title: posts.title }).from(posts).where(eq(posts.author, 42));
        const plan = yield* Explain.explain(query);
        expect(plan.uses(byAuthor)).toBe(true);
        expect(plan.nodes.some((node) => Option.contains(node.relationName, "posts"))).toBe(true);
        expect(plain(plan.root.totalCost)).toBeGreaterThan(0);
        expect(plan.executionTime).toEqual(Option.none());

        const analyzed = yield* Explain.explain(query, { analyze: true, buffers: true });
        const scan = analyzed.nodes.find((node) => Option.contains(node.relationName, "posts"));
        expect(scan?.actualRows).toEqual(Option.some(10));
        expect(yield* Effect.fromOption(analyzed.executionTime)).toBeGreaterThanOrEqual(0);
        expect(yield* Effect.fromOption(analyzed.planningTime)).toBeGreaterThanOrEqual(0);

        // A sequential scan of the whole table, from SQL text.
        const all = yield* Explain.explain(`SELECT count(*) FROM posts`, { costs: false });
        expect(all.nodes.map((node) => node.nodeType)).toContain("Aggregate");
        expect(all.root.totalCost).toEqual(Option.none());
      }),
    );

    test(h, "analyze with rollback runs a delete and keeps the rows", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(`INSERT INTO posts VALUES (1, 1, 'a'), (2, 1, 'b'), (3, 2, 'c')`);
        const del = db.deleteFrom(posts).where(eq(posts.author, 1));
        const plan = yield* Explain.explain(del, { analyze: true, rollback: true });
        expect(plan.root.nodeType).toBe("ModifyTable");
        expect(plan.root.raw["Operation"]).toBe("Delete");
        const left = yield* rawQuery<{ n: number | string }>(`SELECT count(*) AS n FROM posts`);
        expect(Number(left[0]?.n)).toBe(3);
      }),
    );
  });
};
