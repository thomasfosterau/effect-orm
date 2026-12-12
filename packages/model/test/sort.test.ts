import { PgliteClient } from "@effect/sql-pglite";
import { Client, Database, Table, View } from "@thomasfosterau/effect-orm";
import * as Schema from "effect/Schema";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Order from "effect/Order";
import * as R from "effect/Record";
import { describe, expect, it } from "vite-plus/test";
import {
  chronologicalOrder,
  resolveSortOrder,
  sortableColumnsFor,
  UnsupportedSortError,
} from "../src/Sort.ts";

const notes = Table.make("notes", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  rank: Column.integer().nullable(),
  pinned: Column.boolean(),
  action: Column.text(),
  timestamp: Column.timestamp(),
  tags: Column.text().array(),
  body: Column.jsonb(Schema.Unknown),
  search: Column.tsvector().nullable(),
});

/** Never migrated: PGlite here has no pgvector. */
const embeddings = Table.make("embeddings", {
  id: Column.integer().primaryKey(),
  embedding: Column.vector({ dimensions: 2 }),
});

const noteView = View.make("note_view", (q) =>
  q
    .select({
      id: notes.id,
      title: notes.title,
      rank: notes.rank,
      timestamp: notes.timestamp,
      tags: notes.tags,
    })
    .from(notes),
);

const app = Database.make("app", { notes, noteView });

const run = <A, E>(
  body: (db: Effect.Success<ReturnType<typeof Client.make<[typeof app]>>>) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Migrator.apply(app);
      return yield* body(yield* Client.make(app));
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

const sortedKeys = (record: Readonly<Record<string, unknown>>) =>
  Arr.sort(R.keys(record), Order.String);

describe("sortableColumnsFor", () => {
  it("publishes scalar and date columns, leaving out internal, array, json and tsvector ones", () => {
    expect(sortedKeys(sortableColumnsFor(notes))).toEqual([
      "id",
      "pinned",
      "rank",
      "title",
      "updatedAt",
    ]);
    expect(R.keys(sortableColumnsFor(embeddings))).toEqual(["id"]);
  });

  it("judges a view's columns by their codecs, which carry no SQL type", () => {
    expect(sortedKeys(sortableColumnsFor(noteView))).toEqual(["id", "rank", "title", "updatedAt"]);
  });

  it("honours explicit internal and renamed options", () => {
    const sortable = sortableColumnsFor(notes, { internal: ["title"], renamed: {} });
    expect(sortedKeys(sortable)).toEqual(["action", "id", "pinned", "rank", "timestamp"]);
  });

  it("returns the same map for the same relation", () => {
    expect(sortableColumnsFor(noteView)).toBe(sortableColumnsFor(noteView));
  });
});

describe("resolveSortOrder", () => {
  it("closes the fallback with an ascending id tiebreak", () => {
    const order = Effect.runSync(resolveSortOrder({ view: noteView, fallback: [noteView.title] }));
    expect(order).toHaveLength(2);
    expect(order[1]).toMatchObject({ direction: "ASC", expr: { node: noteView.id.node } });
  });

  it("adds no tiebreak to a fallback that already ends on id", () => {
    const fallback = [noteView.title, noteView.id];
    expect(Effect.runSync(resolveSortOrder({ view: noteView, fallback }))).toBe(fallback);
  });

  it("maps the caller's keys and mirrors the last direction in the tiebreak", () => {
    const order = Effect.runSync(
      resolveSortOrder({
        view: noteView,
        sort: [
          { field: "title", direction: "asc" },
          { field: "rank", direction: "desc" },
          { field: "title", direction: "desc" },
        ],
      }),
    );
    expect(order.map((term) => ("direction" in term ? term.direction : "bare"))).toEqual([
      "ASC",
      "DESC",
      "DESC",
    ]);
  });

  it("adds no tiebreak when the caller sorted by id", () => {
    const order = Effect.runSync(
      resolveSortOrder({ view: noteView, sort: [{ field: "id", direction: "desc" }] }),
    );
    expect(order).toHaveLength(1);
  });

  it("rejects a field outside the allow-list, naming what is allowed", () => {
    for (const field of ["tags", "constructor"]) {
      const exit = Effect.runSyncExit(
        resolveSortOrder({ view: noteView, sort: [{ field, direction: "asc" }] }),
      );
      expect(exit).toStrictEqual(
        Exit.fail(
          new UnsupportedSortError({ field, allowed: ["id", "rank", "title", "updatedAt"] }),
        ),
      );
    }
  });

  it("orders real rows totally, newest first by default", () =>
    run((db) =>
      Effect.gen(function* () {
        const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
        yield* db.insert(notes).values(
          [1, 2, 3].map((id) => ({
            id,
            title: id === 3 ? "b" : "a",
            rank: null,
            pinned: false,
            action: "create",
            timestamp: id === 1 ? DateTime.makeUnsafe("2025-01-01T00:00:00Z") : at,
            tags: [],
            body: {},
          })),
        );
        const newest = yield* chronologicalOrder({ view: noteView });
        const byTitle = yield* resolveSortOrder({
          view: noteView,
          sort: [{ field: "title", direction: "desc" }],
        });
        const ids = (order: typeof newest) =>
          db
            .select({ id: noteView.id })
            .from(noteView)
            .orderBy(...order)
            .pipe(Effect.map((rows) => rows.map((row) => row.id)));
        expect(yield* ids(newest)).toEqual([3, 2, 1]);
        expect(yield* ids(byTitle)).toEqual([3, 2, 1]);
      }),
    ));
});
