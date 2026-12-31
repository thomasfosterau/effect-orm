/**
 * Server-side cursors (`Cursor`).
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { asc, Database, gt, Table } from "@thomasfosterau/effect-orm";
import { Column, Cursor } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test } from "../harness.ts";

export const postgresCursors = (h: Harness) => {
  const events = Table.make("events", {
    id: Column.integer().primaryKey(),
    kind: Column.text(),
    at: Column.timestamp(),
  });
  const app = Database.make("pgcursors", { events });

  describe("postgres cursors", () => {
    test(h, "streams a query in batches, decoded", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(
          `INSERT INTO events SELECT i, 'k' || (i % 3), timestamptz '2026-01-01' + i * interval '1 minute'
           FROM generate_series(1, 25) AS i`,
        );
        const query = db
          .select({ id: events.id, at: events.at })
          .from(events)
          .where(gt(events.id, 3))
          .orderBy(asc(events.id));
        const rows = yield* db.transaction(
          Cursor.stream(query, { batchSize: 7 }).pipe(Stream.runCollect),
        );
        const all = Array.from(rows);
        expect(all.map((result) => result.id)).toEqual(
          Array.from({ length: 22 }, (_, index) => index + 4),
        );
        // Decoded like the query: timestamps are DateTimes, not strings.
        expect(all[0]?.at).toBeTypeOf("object");
        // Closed at the end of the stream.
        const open = yield* db.transaction(
          Effect.gen(function* () {
            yield* Cursor.stream(query, { batchSize: 5 }).pipe(Stream.take(3), Stream.runDrain);
            return yield* rawQuery<{ n: number | string }>(
              `SELECT count(*) AS n FROM pg_cursors WHERE name LIKE 'effect_orm_cursor_%'`,
            );
          }),
        );
        expect(Number(open[0]?.n)).toBe(0);
      }),
    );

    test(h, "a scroll cursor fetches and moves in any direction", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* rawQuery(`INSERT INTO events SELECT i, 'k', now() FROM generate_series(1, 10) AS i`);
        const query = db.select({ id: events.id }).from(events).orderBy(asc(events.id));
        const seen = yield* db.transaction(
          Effect.scoped(
            Effect.gen(function* () {
              const cursor = yield* Cursor.open(query, { scroll: true });
              const first = yield* cursor.fetch();
              const last = yield* cursor.fetch("last");
              const back = yield* cursor.fetch({ backward: 2 });
              yield* cursor.move({ absolute: 4 });
              const next = yield* cursor.fetch({ forward: 2 });
              const at = yield* cursor.fetch({ absolute: 1 });

              return { first, last, back, next, at };
            }),
          ),
        );
        expect(seen).toEqual({
          first: [{ id: 1 }],
          last: [{ id: 10 }],
          back: [{ id: 9 }, { id: 8 }],
          next: [{ id: 5 }, { id: 6 }],
          at: [{ id: 1 }],
        });
      }),
    );
  });
};
