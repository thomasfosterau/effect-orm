/**
 * Postgres maintenance statements (`Maintenance`).
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { Database, Index, Table } from "@thomasfosterau/effect-orm";
import { Column, Maintenance } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";

export const postgresMaintenance = (h: Harness) => {
  const posts = Table.make("posts", {
    id: Column.integer().primaryKey(),
    author: Column.integer(),
  });
  const byAuthor = Index.make("posts_by_author", posts, [posts.author]);
  const app = Database.make("pgmaintenance", { posts, byAuthor });

  describe("postgres maintenance", () => {
    test(h, "VACUUM, ANALYZE, REINDEX and CLUSTER", () =>
      Effect.gen(function* () {
        yield* setup(h, app);
        yield* rawQuery(`INSERT INTO posts SELECT i, 100 - i FROM generate_series(1, 100) AS i`);
        yield* rawQuery(`DELETE FROM posts WHERE id > 50`);

        yield* Maintenance.analyze([posts], { skipLocked: true });
        const [stats] = yield* rawQuery<{ n: number | string }>(
          `SELECT reltuples AS n FROM pg_class WHERE oid = 'posts'::regclass`,
        );
        expect(Number(stats?.n)).toBe(50);

        yield* Maintenance.vacuum([posts], { analyze: true, indexCleanup: "on", truncate: true });
        yield* Maintenance.vacuum([posts], { full: true });
        yield* Maintenance.reindex(byAuthor);
        yield* Maintenance.reindex(posts, { verbose: true });

        yield* Maintenance.cluster(posts, byAuthor);
        const [clustered] = yield* rawQuery<{ indisclustered: boolean }>(
          `SELECT indisclustered FROM pg_index WHERE indexrelid = 'posts_by_author'::regclass`,
        );
        expect(clustered?.indisclustered).toBe(true);
        // Again, on the index it was clustered on.
        yield* Maintenance.cluster(posts);
        const rows = yield* rawQuery<{ id: number }>(`SELECT id FROM posts LIMIT 3`);
        expect(rows.map((row) => row.id)).toEqual([50, 49, 48]);
      }),
    );
  });
};
