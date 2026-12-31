/**
 * The operational extensions PlanetScale offers, on a real server where
 * they are installed: pg_cron jobs, HypoPG's hypothetical indexes,
 * pg_partman partition sets, pg_squeeze schedules, wal2json change
 * streams, and pgvector's halfvec/sparsevec with HNSW indexes. Each test
 * skips (with a warning) when its extension isn't available, as on the CI
 * images, which ship only pgvector and PostGIS.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { assert, describe, expect } from "vite-plus/test";
import { asc, Client, Constraint, Database, eq, Table } from "@thomasfosterau/effect-orm";
import * as Index from "@thomasfosterau/effect-orm/TableIndex";
import {
  Column,
  Hypopg,
  PgCron,
  PgPartman,
  PgSqueeze,
  Pgvector,
  Search,
  Table as PgTable,
  Wal2json,
} from "@thomasfosterau/effect-orm-pg";
import { type Harness, plain, rawQuery, setup, test } from "../harness.ts";
import * as Array from "effect/Array";

/** Whether `name` can be installed here; logs a warning when it can't. */
const available = (name: string) =>
  Effect.gen(function* () {
    const rows = yield* rawQuery(`SELECT 1 FROM pg_available_extensions WHERE name = $1`, [name]);
    if (Array.isReadonlyArrayEmpty(rows))
      yield* Effect.logWarning(`${name} is not installed on this server; skipping`);

    return Array.isReadonlyArrayNonEmpty(rows);
  });

/** A `current_setting` row: NULL when the setting isn't defined. */
const SettingRows = Schema.Array(Schema.Struct({ value: Schema.OptionFromNullOr(Schema.String) }));

const setting = (name: string) =>
  rawQuery(`SELECT current_setting($1, true) AS value`, [name]).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SettingRows)),
    Effect.map((rows) => Option.flatMap(Array.head(rows), (row) => row.value)),
  );

export const postgresOpsExtensions = (h: Harness) => {
  describe("PlanetScale's operational extensions", () => {
    test(h, "pg_cron: the migrator schedules, reschedules and unschedules jobs", () =>
      Effect.gen(function* () {
        if (!(yield* available("pg_cron"))) return;
        // pg_cron runs in one database (cron.database_name) and must be preloaded.
        const [db] = yield* rawQuery<{ db: string }>(`SELECT current_database() AS db`);
        assert.isDefined(db);
        if (!Option.contains(yield* setting("cron.database_name"), db.db)) {
          yield* Effect.logWarning("pg_cron is not loaded for this database; skipping");
          return;
        }
        const name = `effect_orm_${Date.now().toString(36)}`;
        const cleanup = PgCron.unschedule(name).pipe(Effect.ignore);
        yield* Effect.gen(function* () {
          const v1 = Database.make(
            "cron1",
            PgCron.extension,
            PgCron.job(name, "0 3 * * *", "SELECT 1"),
          );
          yield* h.migrator.apply(v1);
          let job = (yield* PgCron.jobs).find((jobInfo) => Option.contains(jobInfo.name, name));
          expect(job).toMatchObject({ schedule: "0 3 * * *", command: "SELECT 1", active: true });

          const v2 = Database.make(
            "cron1",
            PgCron.extension,
            PgCron.job(name, "30 seconds", "SELECT 2", { active: false }),
          );
          yield* h.migrator.apply(v2);
          job = (yield* PgCron.jobs).find((jobInfo) => Option.contains(jobInfo.name, name));
          expect(job).toMatchObject({ schedule: "30 seconds", command: "SELECT 2", active: false });

          yield* h.migrator.apply(Database.make("cron1", PgCron.extension));
          expect((yield* PgCron.jobs).some((jobInfo) => Option.contains(jobInfo.name, name))).toBe(
            false,
          );
        }).pipe(Effect.ensuring(cleanup));
      }),
    );

    test(h, "HypoPG: plans a query with indexes that don't exist", () =>
      Effect.gen(function* () {
        if (!(yield* available("hypopg"))) return;
        const posts = Table.make("posts", {
          id: Column.integer().primaryKey(),
          author: Column.integer(),
          title: Column.text(),
        });
        yield* setup(h, Database.make("hypo", Hypopg.extension.with({ schema: "public" }), posts));
        yield* rawQuery(
          `INSERT INTO posts SELECT i, i % 1000, 'post ' || i FROM generate_series(1, 20000) AS i`,
        );
        yield* rawQuery(`ANALYZE posts`);

        const byAuthor = Index.make("posts_author", posts, [posts.author]);
        const query = `SELECT * FROM posts WHERE author = 42`;
        const without = yield* Hypopg.explain([], query);
        expect(without.uses(byAuthor)).toBe(false);
        const withIndex = yield* Hypopg.explain([byAuthor], query);
        expect(withIndex.uses(byAuthor)).toBe(true);
        expect(withIndex.indexes).toContain("posts_author");
        expect(withIndex.cost).toBeLessThan(without.cost);
        expect(Array.getUnsafe(withIndex.hypothetical, 0).size).toBeGreaterThan(0);
        // Nothing was built, and nothing is left behind.
        const left = yield* rawQuery(`SELECT * FROM hypopg_list_indexes`);
        expect(left).toEqual([]);
        expect(yield* Hypopg.estimateSize(byAuthor)).toBeGreaterThan(0);
      }),
    );

    test(h, "pg_partman: a range-partitioned table gets its partitions", () =>
      Effect.gen(function* () {
        if (!(yield* available("pg_partman"))) return;
        const events = PgTable.partitionBy(
          Table.make(
            "events",
            {
              id: Column.integer(),
              at: Column.timestamp(),
              kind: Column.text(),
            },
            (table) => [Constraint.primaryKey({ columns: [table.id, table.at] })],
          ),
          "range",
          [(table) => table.at],
        );
        const managed = PgPartman.parent(events, events.at, "1 day", {
          premake: 2,
          retention: "30 days",
        });
        const app = Database.make("partman", PgPartman.extension, events, managed);
        const plan = yield* h.migrator.apply(app);
        expect(plan.statements.join("\n")).toContain(`PARTITION BY RANGE ("at")`);
        const cleanup = rawQuery(
          `DELETE FROM partman.part_config WHERE parent_table = current_schema() || '.events'`,
        ).pipe(Effect.ignore);
        yield* Effect.gen(function* () {
          const parts = yield* PgPartman.partitions(events);
          // Two days back, today, two ahead.
          expect(parts.length).toBe(5);
          const [config] = yield* rawQuery<{ retention: string; premake: number }>(
            `SELECT retention, premake FROM partman.part_config WHERE parent_table = current_schema() || '.events'`,
          );
          expect(config).toEqual({ retention: "30 days", premake: 2 });

          const db = yield* Client.make(app);
          yield* db.insert(events).values([{ id: 1, at: Column.now(), kind: "signup" }]);
          expect(yield* db.select({ kind: events.kind }).from(events)).toEqual([
            { kind: "signup" },
          ]);
          yield* PgPartman.runMaintenance(events);

          // A changed setting is an UPDATE of part_config.
          const changed = Database.make(
            "partman",
            PgPartman.extension,
            events,
            PgPartman.parent(events, events.at, "1 day", { premake: 3, retention: "60 days" }),
          );
          const next = yield* h.migrator.apply(changed);
          expect(next.statements).toHaveLength(1);
          expect(next.statements[0]).toMatch(/^UPDATE "partman"\.part_config SET premake = 3/);
        }).pipe(Effect.ensuring(cleanup));
      }),
    );

    test(h, "pg_squeeze: a schedule is a row in squeeze.tables", () =>
      Effect.gen(function* () {
        if (!(yield* available("pg_squeeze"))) return;
        const logs = Table.make("logs", { id: Column.integer().primaryKey(), line: Column.text() });
        const scheduled = PgSqueeze.schedule(
          logs,
          { hours: [3], minutes: [30] },
          { freeSpaceExtra: 30 },
        );
        yield* h.migrator.apply(Database.make("squeeze", PgSqueeze.extension, logs, scheduled));
        const cleanup = rawQuery(
          `DELETE FROM squeeze.tables WHERE tabschema = current_schema()`,
        ).pipe(Effect.ignore);
        yield* Effect.gen(function* () {
          const rows = yield* rawQuery<{
            tabname: string;
            free_space_extra: number;
            hours: string;
          }>(
            `SELECT tabname, free_space_extra, (schedule).hours::text AS hours FROM squeeze.tables WHERE tabschema = current_schema()`,
          );
          expect(rows).toEqual([{ tabname: "logs", free_space_extra: 30, hours: "{3}" }]);
          yield* h.migrator.apply(Database.make("squeeze", PgSqueeze.extension, logs));
          expect(
            yield* rawQuery(`SELECT 1 FROM squeeze.tables WHERE tabschema = current_schema()`),
          ).toEqual([]);
        }).pipe(Effect.ensuring(cleanup));
      }),
    );

    test(h, "wal2json: reads typed row changes from a slot", () =>
      Effect.gen(function* () {
        if (!Option.contains(yield* setting("wal_level"), "logical")) {
          yield* Effect.logWarning("wal_level is not logical; skipping wal2json");
          return;
        }
        const notes = Table.make("notes", {
          id: Column.integer().primaryKey(),
          body: Column.text(),
        });
        const app = Database.make("wal", notes);
        const db = yield* setup(h, app);
        const slot = `effect_orm_${Date.now().toString(36)}`;
        const created = yield* Wal2json.createSlot(slot).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!created) {
          yield* Effect.logWarning("wal2json is not installed on this server; skipping");
          return;
        }
        yield* db.insert(notes).values([{ id: 1, body: "hello" }]);
        yield* db.update(notes).set({ body: "bye" }).where(eq(notes.id, 1));
        yield* Effect.gen(function* () {
          const peeked = yield* Wal2json.peek(slot, { tables: [notes] });
          expect(peeked.filter((change) => Wal2json.isFor(change, notes)).length).toBeGreaterThan(
            0,
          );
          const changes = yield* Wal2json.changes(slot, { tables: [notes], transactions: false });
          expect(changes.map((change) => change.action)).toEqual(["I", "U"]);
          const [insert, update] = changes;
          assert(insert?.action === "I" && update?.action === "U");
          expect(Wal2json.row(insert)).toEqual({ id: 1, body: "hello" });
          expect(Wal2json.row(update)).toEqual({ id: 1, body: "bye" });
          expect(insert.columns[0]).toEqual({ name: "id", type: "integer", value: 1 });
          // Consumed.
          expect(yield* Wal2json.changes(slot, { tables: [notes] })).toEqual([]);
        }).pipe(Effect.ensuring(Wal2json.dropSlot(slot).pipe(Effect.ignore)));
      }),
    );

    test(h, "pgvector: halfvec and sparsevec columns, HNSW index, search settings", () =>
      Effect.gen(function* () {
        if (!(yield* available("vector"))) return;
        const [version] = yield* rawQuery<{ v: string }>(
          `SELECT default_version AS v FROM pg_available_extensions WHERE name = 'vector'`,
        );
        assert.isDefined(version);
        const [major, minor] = version.v.split(".").map(Number);
        assert.isDefined(minor);
        if (major === 0 && minor < 7) {
          yield* Effect.logWarning(`pgvector ${version.v} has no halfvec or sparsevec; skipping`);
          return;
        }
        const pgvector = Pgvector.extension.with({ schema: "public" });
        const items = Table.make("items", {
          id: Column.integer().primaryKey(),
          half: Column.halfvec(3),
          sparse: Column.sparsevec(5).nullable(),
        });
        const byHalf = Pgvector.hnsw("items_half", items, items.half, { distance: "cosine", m: 8 });
        const app = Database.make("vec", pgvector, items, byHalf);
        const plan = yield* h.migrator.apply(app);
        expect(plan.statements.join("\n")).toContain(
          `USING hnsw ("half" halfvec_cosine_ops) WITH (m = 8)`,
        );
        const db = yield* Client.make(app);
        yield* db.insert(items).values([
          { id: 1, half: [1, 0, 0], sparse: { dimensions: 5, values: { 1: 1, 5: 2 } } },
          { id: 2, half: [0, 1, 0], sparse: Option.none() },
          { id: 3, half: [0.9, 0.1, 0], sparse: { dimensions: 5, values: {} } },
        ]);
        const nearest = yield* Pgvector.withSearch(
          db
            .select({ id: items.id, half: items.half, sparse: items.sparse })
            .from(items)
            .orderBy(asc(Search.cosineDistance(items.half, [1, 0, 0])))
            .limit(2),
          { efSearch: 10 },
        );
        expect(plain(nearest)).toEqual([
          { id: 1, half: [1, 0, 0], sparse: { dimensions: 5, values: { 1: 1, 5: 2 } } },
          {
            id: 3,
            // Half precision: 0.9 and 0.1 come back rounded.
            half: [expect.closeTo(0.9, 3), expect.closeTo(0.1, 3), 0],
            sparse: { dimensions: 5, values: {} },
          },
        ]);
        const sparse = yield* db
          .select({ d: Search.l2Distance(items.sparse, { dimensions: 5, values: { 1: 1 } }) })
          .from(items)
          .where(eq(items.id, 1))
          .one();
        expect(plain(sparse.d)).toBe(2);
      }),
    );
  });
};
