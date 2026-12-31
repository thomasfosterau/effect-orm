import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database, eq, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Explain, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const posts = Table.make("posts", {
  id: Column.integer().primaryKey(),
  author: Column.integer(),
  title: Column.text(),
});
const byAuthor = Index.make("posts_by_author", posts, [posts.author]);
const app = Database.make("x", { posts, byAuthor });

describe("SQLite EXPLAIN QUERY PLAN", () => {
  it.effect("reads the steps, the indexes used and full scans", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);

        const search = yield* Explain.queryPlan(
          db.select({ title: posts.title }).from(posts).where(eq(posts.author, 42)),
        );
        expect(search.uses(byAuthor)).toBe(true);
        expect(search.steps[0]).toMatchObject({
          operation: "SEARCH",
          table: "posts",
          index: "posts_by_author",
        });
        expect(search.fullScans).toEqual([]);

        const byId = yield* Explain.queryPlan(db.select().from(posts).where(eq(posts.id, 1)));
        expect(byId.steps[0]?.primaryKey).toBe(true);

        const scan = yield* Explain.queryPlan(
          `SELECT title FROM posts WHERE title LIKE 'a%' ORDER BY title`,
        );
        expect(scan.fullScans).toEqual(["posts"]);
        expect(scan.all.map((step) => step.operation)).toContain("USE TEMP B-TREE FOR ORDER BY");
      }),
    ),
  );

  it("nests steps under their parents", () => {
    const plan = Explain.fromRows([
      { id: 2, parent: 0, detail: "CO-ROUTINE sub" },
      { id: 5, parent: 2, detail: "SCAN t" },
      { id: 9, parent: 0, detail: "SCAN sub" },
    ]);
    expect(plan.steps.map((step) => step.detail)).toEqual(["CO-ROUTINE sub", "SCAN sub"]);
    expect(plan.steps[0]?.children[0]?.table).toBe("t");
    expect(plan.all).toHaveLength(3);
    expect(plan.fullScans).toEqual(["t", "sub"]);
  });
});
