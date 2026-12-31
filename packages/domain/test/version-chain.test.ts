import { plain } from "./plain.ts";
import { PgliteClient } from "@effect/sql-pglite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Database } from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema } from "@thomasfosterau/effect-orm-pg";
import { VersionChain, VersionTree } from "../src/index.ts";

const catalogue = PgSchema.make("catalogue");
const tree = VersionTree.define({
  work: { columns: { title: Column.text() } },
  book: {
    parent: "work",
    leaf: { pages: Column.integer().nullable() },
    keyed: { name: "locale", columns: { blurb: Column.text().nullable() } },
  },
  film: { parent: "work", leaf: { minutes: Column.integer().nullable() } },
});
const tables = VersionTree.tables(tree, {
  schema: catalogue,
  root: {
    identityColumns: { slug: Column.text().nullable() },
    versionColumns: { proposedBy: Column.text().nullable().named("proposed_by") },
    pointers: ["live"],
  },
});
const views = VersionTree.views(tree, tables, { schema: catalogue, pointers: { live: ["book"] } });
const app = Database.make("app", catalogue, VersionTree.group(tables, views));

class Db extends Client.Service<Db>()("test/Db", [app]) {}
const chain = VersionChain.make({ tree, tables, client: Db });

const run = <A, E>(effect: Effect.Effect<A, E, Db>) =>
  Effect.gen(function* () {
    yield* Migrator.apply(app);
    return yield* effect;
  }).pipe(Effect.provide(Db.layerFromEnv.pipe(Layer.provideMerge(PgliteClient.layer()))));

describe("VersionChain", () => {
  it.effect("creates, appends, reads back and keeps its history", () =>
    run(
      Effect.gen(function* () {
        const { id, version } = yield* chain.book.create({
          state: { title: "Dune", pages: 412 },
          keyed: { fr: { blurb: "Épice" } },
          identity: { slug: "dune" },
          actor: Option.some("ada"),
        });
        expect(version).toBe(0n);
        const next = yield* chain.book.update({
          id,
          patch: { pages: 896 },
          keyed: { en: Option.some({ blurb: "Spice" }), fr: Option.none() },
          actor: Option.some("ada"),
          root: { proposedBy: "bea" },
          expectedVersion: 0n,
        });
        expect(next.version).toBe(1n);

        const head = yield* chain.book.load(id);
        expect(
          plain(
            Option.map(head, ({ version: ver, action, state, keyed }) => ({
              version: ver,
              action,
              state,
              keyed,
            })),
          ),
        ).toEqual({
          version: 1n,
          action: "update",
          state: { title: "Dune", pages: 896 },
          keyed: { en: { blurb: "Spice" } },
        });
        const v0 = yield* chain.book.getVersion(id, 0n);
        expect(plain(v0.state)).toEqual({ title: "Dune", pages: 412 });
        expect(plain(v0.keyed)).toEqual({ fr: { blurb: "Épice" } });
        expect(DateTime.isDateTime(v0.timestamp)).toBe(true);

        const stale = yield* Effect.flip(
          chain.book.update({ id, patch: { pages: 1 }, actor: Option.none(), expectedVersion: 0n }),
        );
        expect(stale).toEqual(
          new VersionChain.StaleVersion({ type: "book", id, expected: 0n, current: 1n }),
        );

        const deleted = yield* chain.book.delete(id, { actor: Option.some("ada") });
        expect(deleted).toEqual({ id, version: 2n, alreadyDeleted: false });
        expect(yield* chain.book.delete(id, { actor: Option.some("ada") })).toEqual({
          id,
          version: 2n,
          alreadyDeleted: true,
        });
        expect(
          yield* Effect.flip(chain.book.update({ id, patch: {}, actor: Option.none() })),
        ).toEqual(new VersionChain.NodeNotFound({ type: "book", id }));
        const restored = yield* chain.book.restoreVersion(id, 0n, { actor: Option.some("ada") });
        expect(restored.version).toBe(3n);
        expect(plain((yield* chain.book.getVersion(id, 3n)).state)).toEqual({
          title: "Dune",
          pages: 412,
        });

        const history = yield* chain.book.history(id);
        expect(history.map(({ version: ver, action }) => [ver, action])).toEqual([
          [0n, "create"],
          [1n, "update"],
          [2n, "delete"],
          [3n, "update"],
        ]);
        expect(yield* chain.book.history(id, 2)).toHaveLength(2);

        // Another leaf's chain sees none of it.
        expect(yield* chain.film.head(id)).toEqual(Option.none());
        expect(yield* Effect.flip(chain.film.history(id))).toEqual(
          new VersionChain.NodeNotFound({ type: "film", id }),
        );
        expect(yield* chain.book.head("not-a-uuid")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("refuses a taken id, keeps the caller's transaction usable, and moves pointers", () =>
    run(
      Effect.gen(function* () {
        const db = yield* Db;
        const id = "6d4a8a5c-0b0e-4f5a-9b67-1f6f0f0c1d2e";
        yield* db.transaction(
          Effect.gen(function* () {
            yield* chain.film.create({
              id,
              state: { title: "Alien", minutes: 117 },
              actor: Option.none(),
            });
            const again = yield* Effect.flip(
              chain.book.create({ id, state: { title: "Alien" }, actor: Option.none() }),
            );
            expect(again).toEqual(new VersionChain.NodeAlreadyExists({ type: "book", id }));
            // The failed create rolled back to its savepoint: the transaction goes on.
            yield* chain.film.update({ id, patch: { minutes: 116 }, actor: Option.none() });
          }),
        );
        expect(Option.map(yield* chain.film.head(id), (entry) => entry.version)).toEqual(
          Option.some(1n),
        );

        const book = yield* chain.book.create({ state: { title: "Dune" }, actor: Option.none() });
        yield* chain.book.setPointer({
          pointer: "live",
          id: book.id,
          version: Option.some(0n),
          actor: Option.some("ada"),
        });
        const live = yield* db
          .select({ id: views.pointers.live.leaves.book.id })
          .from(views.pointers.live.leaves.book);
        expect(live).toEqual([{ id: book.id }]);
        expect(
          yield* Effect.flip(
            chain.book.setPointer({
              pointer: "live",
              id: book.id,
              version: Option.some(5n),
              actor: Option.none(),
            }),
          ),
        ).toEqual(new VersionChain.VersionNotFound({ type: "book", id: book.id, version: 5n }));
      }),
    ),
  );
});

describe("VersionChain with generated columns", () => {
  const archive = PgSchema.make("archive");
  const generatedTree = VersionTree.define({
    doc: {
      columns: {
        title: Column.text(),
        shout: Column.text().nullable().generatedAlwaysAs("upper(title)"),
      },
    },
    memo: {
      parent: "doc",
      leaf: { body: Column.text().nullable() },
      keyed: {
        name: "locale",
        columns: {
          blurb: Column.text().nullable(),
          blurbLength: Column.integer().nullable().generatedAlwaysAs("length(blurb)"),
        },
      },
    },
  });
  const generatedTables = VersionTree.tables(generatedTree, { schema: archive });
  const generatedApp = Database.make(
    "archive-app",
    archive,
    VersionTree.group(
      generatedTables,
      VersionTree.views(generatedTree, generatedTables, { schema: archive }),
    ),
  );
  class ArchiveDb extends Client.Service<ArchiveDb>()("test/ArchiveDb", [generatedApp]) {}
  const generatedChain = VersionChain.make({
    tree: generatedTree,
    tables: generatedTables,
    client: ArchiveDb,
  });

  it.live("reads generated columns back and leaves them out of every write", () =>
    Effect.gen(function* () {
      yield* Migrator.apply(generatedApp);
      const { id } = yield* generatedChain.memo.create({
        state: { title: "Spice", body: "a" },
        keyed: { en: { blurb: "melange" } },
        actor: Option.none(),
      });
      // The update carries the head forward, generated values included.
      yield* generatedChain.memo.update({ id, patch: { body: "b" }, actor: Option.none() });
      yield* generatedChain.memo.delete(id, { actor: Option.none() });
      yield* generatedChain.memo.restoreVersion(id, 0n, { actor: Option.none() });
      const head = yield* generatedChain.memo.load(id);
      expect(
        plain(Option.map(head, ({ version, state, keyed }) => ({ version, state, keyed }))),
      ).toEqual({
        version: 3n,
        state: { title: "Spice", shout: "SPICE", body: "a" },
        keyed: { en: { blurb: "melange", blurbLength: 7 } },
      });
    }).pipe(Effect.provide(ArchiveDb.layerFromEnv.pipe(Layer.provideMerge(PgliteClient.layer())))),
  );
});
