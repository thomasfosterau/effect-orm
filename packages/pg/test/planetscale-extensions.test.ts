/**
 * The third-party extensions PlanetScale offers, as far as PGlite can take
 * them: none of them load into PGlite, so these tests check the SQL each
 * module writes (migrations, expressions, hints) and run what plain
 * Postgres can (PARTITION BY, the codecs). The real-server suite in
 * packages/integration covers pg_cron, HypoPG, pg_partman, pg_squeeze,
 * wal2json and pgvector where they are installed.
 */
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  Database,
  Dialect,
  eq,
  Migration,
  Snapshot,
  Table,
} from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import {
  Column,
  Migrator,
  PgCron,
  PgDuckdb,
  PgHintPlan,
  PgSchema,
  PgPartman,
  PgSqueeze,
  Pgvector,
  Pgvectorscale,
  Roaringbitmap,
  Table as PgTable,
  Timescaledb,
  Tin,
  Tinql,
  Wal2json,
} from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer({})));

/** An expression's SQL, with parameters inlined. */
const sqlOf = (expr: Expr<unknown, string>) =>
  new Dialect.Compiler(Dialect.postgres, true).node(expr.node);

const docs = Table.make("docs", {
  id: Column.integer().primaryKey(),
  body: Column.text(),
  embedding: Pgvector.vector(3),
  tags: Column.roaringbitmap().nullable(),
});

const events = PgTable.partitionBy(
  Table.make(
    "events",
    { id: Column.integer(), at: Column.timestamp(), kind: Column.text() },
    (table) => [Constraint.primaryKey({ columns: [table.id, table.at] })],
  ),
  "range",
  [(table) => table.at],
);

describe("TINQL", () => {
  it("escapes terms and builds queries", () => {
    expect(Tinql.render("apple")).toBe("apple");
    expect(Tinql.render("new york")).toBe(`"new york"`);
    expect(Tinql.render("AND")).toBe(`"AND"`);
    expect(Tinql.render(`say "hi"`)).toBe(`"say \\"hi\\""`);
    expect(Tinql.render(Tinql.and("apple", Tinql.not("pie")))).toBe("(apple AND NOT pie)");
    expect(
      Tinql.render(Tinql.or("a", Tinql.phrase(["b", Option.none(), ["c", "d"]], { slop: 2 }))),
    ).toBe(`(a OR "b _ [c d]"~2)`);
    expect(Tinql.render(Tinql.fuzzy("aple", 1))).toBe("aple~1");
    expect(Tinql.render(Tinql.boost("apple", 2))).toBe("(apple)^2");
    expect(Tinql.render(Tinql.near(3, "a", "b"))).toBe("(a NEAR/3 b)");
    expect(Tinql.render(Tinql.followedBy(1, "a", "b"))).toBe("(a THEN/1 b)");
    expect(Tinql.render(Tinql.prefix("app"))).toBe("app*");
    expect(Tinql.render(Tinql.anyOf("a", "b"))).toBe("[a b]");
    expect(Tinql.render(Tinql.term(" "))).toBe("");
    expect(() => Tinql.near(-1, "a", "b")).toThrow(/whole number/);
  });

  it("places a query in part of the document", () => {
    expect(Tinql.render(Tinql.inPosition("a", { first: 10 }))).toBe("(a IN FIRST 10 WORDS)");
    expect(Tinql.render(Tinql.inPosition("a", { lastPercent: 25 }))).toBe("(a IN LAST 25%)");
    expect(Tinql.render(Tinql.inPosition("a", { middlePercent: 50 }))).toBe("(a IN MIDDLE 50%)");
    expect(Tinql.render(Tinql.inPosition("a", { words: [2, 5] }))).toBe("(a IN WORDS 2 TO 5)");
    expect(() => Tinql.inPosition("a", { firstPercent: 150 })).toThrow(/a number in \[0..100\]/);
  });

  it("can be imported dynamically (no `then` export)", async () => {
    const mod = await import("../src/Tinql.ts");
    expect(mod.render("x")).toBe("x");
  });
});

describe("TIN", () => {
  it("searches with ==> and scores by ctid", () => {
    expect(sqlOf(Tin.search(docs.body, Tinql.and("apple", "pie")))).toBe(
      `("docs"."body" ==> '(apple AND pie)')`,
    );
    expect(sqlOf(Tin.searchAny(docs.body, ["a", Tinql.phrase("b c")]))).toBe(
      `("docs"."body" ==> ANY (ARRAY['a', '"b c"']::text[]))`,
    );
    expect(sqlOf(Tin.score(docs))).toMatch(/^tin\.score\("docs"\."ctid"/);
  });

  it.effect("indexes a text column USING tin", () =>
    run(
      Effect.gen(function* () {
        const byBody = Tin.index("docs_body", docs, docs.body, { stemmer: "en", k1: 1.2 });
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            Tin.extension,
            Pgvector.extension,
            Roaringbitmap.extension,
            docs,
            byBody,
          ),
        );
        expect(plan.statements).toContain(`CREATE EXTENSION IF NOT EXISTS "tin"`);
        expect(plan.statements.join("\n")).toContain(
          `CREATE INDEX "docs_body" ON "docs" USING tin ("body") WITH (k1 = 1.2, stemmer = 'en')`,
        );
      }),
    ),
  );
});

describe("roaringbitmap", () => {
  it("decodes the portable serialization and the array form", () => {
    // {1, 2, 65537}: two array containers, no runs.
    const bytes = new Uint8Array([
      0x3a,
      0x30,
      0,
      0,
      2,
      0,
      0,
      0, // cookie 12346, 2 containers
      0,
      0,
      1,
      0,
      1,
      0,
      0,
      0, //       key 0, 2 values; key 1, 1 value
      24,
      0,
      0,
      0,
      28,
      0,
      0,
      0, //     offsets
      1,
      0,
      2,
      0,
      1,
      0, //             values
    ]);
    expect(Roaringbitmap.deserialize(bytes)).toEqual(Option.some([1, 2, 65537]));
    const hex = `\\x${[...bytes].map((bound) => bound.toString(16).padStart(2, "0")).join("")}`;
    const decode = Schema.decodeUnknownSync(Roaringbitmap.codec);
    expect(decode(hex)).toEqual([1, 2, 65537]);
    expect(decode("{3,4}")).toEqual([3, 4]);
    expect(decode("{}")).toEqual([]);
    expect(Schema.encodeSync(Roaringbitmap.codec)([1, 4294967295])).toBe("{1,-1}");
  });

  it("writes its operators and functions", () => {
    expect(sqlOf(Roaringbitmap.contains(docs.tags, 3))).toMatch(/"docs"\."tags" @> /);
    expect(sqlOf(Roaringbitmap.cardinality(Roaringbitmap.or(docs.tags, [1, 2])))).toMatch(
      /^rb_cardinality\(\("docs"\."tags" \| /,
    );
  });
});

describe("pgvector", () => {
  it.effect("writes HNSW and IVFFlat indexes with the right operator class", () =>
    run(
      Effect.gen(function* () {
        const items = Table.make("items", {
          id: Column.integer().primaryKey(),
          half: Column.halfvec(3),
          sparse: Column.sparsevec(10),
        });
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            Pgvector.extension,
            items,
            Pgvector.hnsw("items_half", items, items.half, { distance: "l2", efConstruction: 100 }),
            Pgvector.ivfflat("items_sparse", items, items.sparse, {
              distance: "innerProduct",
              lists: 10,
            }),
          ),
        );
        const sql = plan.statements.join("\n");
        expect(sql).toContain(`"half" halfvec(3) NOT NULL`);
        expect(sql).toContain(`"sparse" sparsevec(10) NOT NULL`);
        expect(sql).toContain(`USING hnsw ("half" halfvec_l2_ops) WITH (ef_construction = 100)`);
        expect(sql).toContain(`USING ivfflat ("sparse" sparsevec_ip_ops) WITH (lists = 10)`);
      }),
    ),
  );

  it("encodes sparse vectors as pgvector's text", () => {
    const codec = Pgvector.sparseCodec(5);
    expect(Schema.encodeSync(codec)({ dimensions: 5, values: { 1: 1, 4: 2.5 } })).toBe(
      "{1:1,4:2.5}/5",
    );
    expect(Schema.decodeSync(codec)("{1:1,4:2.5}/5")).toEqual({
      dimensions: 5,
      values: { 1: 1, 4: 2.5 },
    });
  });

  it.effect("pgvectorscale: a DiskANN index", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            Pgvector.extension,
            Pgvectorscale.extension,
            docs,
            Roaringbitmap.extension,
            Pgvectorscale.diskann("docs_embedding", docs, docs.embedding, {
              distance: "cosine",
              numNeighbors: 50,
            }),
          ),
        );
        expect(plan.statements).toContain(`CREATE EXTENSION IF NOT EXISTS "vectorscale"`);
        expect(plan.statements.join("\n")).toContain(
          `USING diskann ("embedding" vector_cosine_ops) WITH (num_neighbors = 50)`,
        );
      }),
    ),
  );
});

describe("PARTITION BY", () => {
  it.effect("creates a partitioned table that takes rows through its partitions", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("app", events);
        const plan = yield* Migrator.apply(app);
        expect(plan.statements[0]).toMatch(/\) PARTITION BY RANGE \("at"\)$/);
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(
          `CREATE TABLE events_all PARTITION OF events FOR VALUES FROM (MINVALUE) TO (MAXVALUE)`,
        );
        const db = yield* Client.make(app);
        yield* db.insert(events).values([{ id: 1, at: Column.now(), kind: "a" }]);
        expect(
          yield* db.select({ kind: events.kind }).from(events).where(eq(events.id, 1)),
        ).toEqual([{ kind: "a" }]);
        // Changing the partitioning is refused.
        const repartitioned = PgTable.partitionBy(
          Table.make(
            "events",
            {
              id: Column.integer(),
              at: Column.timestamp(),
              kind: Column.text(),
            },
            (table) => [Constraint.primaryKey({ columns: [table.id, table.at] })],
          ),
          "list",
          [(table) => table.kind],
        );
        const refused = yield* Effect.flip(Migrator.plan(Database.make("app", repartitioned)));
        expect(String(refused)).toMatch(/partition/i);
      }),
    ),
  );
});

const partmanSnapshot = (interval: string, retention: string) =>
  Snapshot.fromDatabase(
    Database.make(
      "app",
      PgPartman.extension,
      events,
      PgPartman.parent(events, events.at, interval, { retention }),
    ),
    Dialect.postgres,
  );
const rendered = (from: Snapshot.Snapshot, to: Snapshot.Snapshot) =>
  Migration.render(Migrator.renderer, from, to, Snapshot.diff(from, to)).statements;

describe("pg_partman", () => {
  it.effect("creates the parent and its settings", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            PgPartman.extension,
            events,
            PgPartman.parent(events, events.at, "1 day", { premake: 7, retention: "90 days" }),
          ),
        );
        expect(plan.statements).toContain(`CREATE SCHEMA IF NOT EXISTS "partman"`);
        expect(plan.statements).toContain(
          `CREATE EXTENSION IF NOT EXISTS "pg_partman" SCHEMA "partman"`,
        );
        expect(plan.statements).toContain(
          `SELECT "partman".create_parent(p_parent_table => current_schema() || '.events', p_control => 'at', p_interval => '1 day', p_premake => 7)`,
        );
        expect(plan.statements.at(-1)).toMatch(
          /^UPDATE "partman"\.part_config SET premake = 7, .*retention = '90 days'/,
        );
      }),
    ),
  );

  it("needs a partitioned table", () => {
    expect(() => PgPartman.parent(docs, docs.id, 1000)).toThrow(/partitioned first/);
  });

  it("updates a parent's settings in place, and refuses a new interval", () => {
    const daily = partmanSnapshot("1 day", "90 days");
    expect(rendered(daily, partmanSnapshot("1 day", "30 days"))).toEqual([
      expect.stringMatching(
        /^UPDATE "partman"\.part_config SET .*retention = '30 days'.* WHERE parent_table = /,
      ),
    ]);
    expect(() => rendered(daily, partmanSnapshot("1 week", "90 days"))).toThrow(
      /needs a hand-written migration/,
    );
  });
});

describe("TimescaleDB", () => {
  it.effect("makes a hypertable after its table", () =>
    run(
      Effect.gen(function* () {
        const metrics = Table.make("metrics", {
          at: Column.timestamp(),
          device: Column.integer(),
          value: Column.doublePrecision(),
        });
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            Timescaledb.extension,
            metrics,
            Timescaledb.hypertable(metrics, metrics.at, {
              chunkInterval: "1 day",
              hash: { column: metrics.device, partitions: 4 },
            }),
          ),
        );
        expect(plan.statements.slice(-2)).toEqual([
          `SELECT create_hypertable('"metrics"', by_range('at', INTERVAL '1 day'), if_not_exists => true)`,
          `SELECT add_dimension('"metrics"', by_hash('device', 4), if_not_exists => true)`,
        ]);
        expect(sqlOf(Timescaledb.timeBucket("15 minutes", metrics.at))).toBe(
          `time_bucket('15 minutes'::interval, "metrics"."at")`,
        );
      }),
    ),
  );
});

describe("pg_cron", () => {
  it.effect("schedules a job, and checks its schedule", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            PgCron.extension,
            PgCron.job("nightly", "0 3 * * *", "VACUUM ANALYZE"),
            PgCron.job("maintenance", "@hourly", PgPartman.maintenanceCommand(), { active: false }),
          ),
        );
        expect(plan.statements).toContain(
          `SELECT cron.schedule('nightly', '0 3 * * *', 'VACUUM ANALYZE')`,
        );
        expect(plan.statements).toContain(
          `SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'maintenance'), active => false)`,
        );
        expect(() => PgCron.job("bad", "every day", "SELECT 1")).toThrow(/is not a cron schedule/);
      }),
    ),
  );
});

describe("pg_squeeze", () => {
  it.effect("registers a table's schedule", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.plan(
          Database.make(
            "app",
            PgSqueeze.extension,
            docs,
            Pgvector.extension,
            Roaringbitmap.extension,
            PgSqueeze.schedule(docs, { hours: [2], minutes: [0] }, { minSize: 64 }),
          ),
        );
        expect(plan.statements.at(-1)).toBe(
          `INSERT INTO squeeze.tables (tabschema, tabname, schedule, min_size) VALUES (current_schema(), 'docs', ROW('{0}', '{2}', NULL, NULL, NULL)::squeeze.schedule, 64)`,
        );
      }),
    ),
  );
});

describe("pg_hint_plan", () => {
  it.effect("writes hints and prepends them to queries", () =>
    run(
      Effect.gen(function* () {
        expect(
          PgHintPlan.comment([
            PgHintPlan.indexScan(docs, "docs_pkey"),
            PgHintPlan.leading([[docs, "b"], "c"]),
            PgHintPlan.rows([docs, "b"], { multiply: 10 }),
            PgHintPlan.set("enable_seqscan", false),
          ]),
        ).toBe(
          `/*+ IndexScan(docs docs_pkey) Leading(((docs b) c)) Rows(docs b *10) Set(enable_seqscan off) */`,
        );
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ q: string }>`SELECT current_query() AS q`.pipe(
          PgHintPlan.hinted(PgHintPlan.seqScan("docs")),
        );
        assert.isDefined(row);
        expect(row.q).toMatch(/^\/\*\+ SeqScan\(docs\) \*\/ SELECT current_query\(\)/);
      }),
    ),
  );

  it("refuses text that could leave the hint comment", () => {
    // Quoting doesn't help inside a comment, and stripping "*/" once turns "**//" into one.
    expect(() => PgHintPlan.seqScan("x**//; DROP TABLE docs; --")).toThrow(/can't contain/);
    expect(() => PgHintPlan.indexScan(docs, "i/*")).toThrow(/can't contain/);
    expect(() =>
      PgHintPlan.comment([{ [PgHintPlan.TypeId]: PgHintPlan.TypeId, text: "SeqScan(a) */ x" }]),
    ).toThrow(/can't contain/);
    expect(() => PgHintPlan.set("work_mem", "1 */ DROP TABLE docs; /*")).toThrow(/plain setting/);
    expect(() => PgHintPlan.set("work_mem", "64MB'")).toThrow(/plain setting/);
    expect(PgHintPlan.set("work_mem", "64MB").text).toBe("Set(work_mem 64MB)");
    expect(PgHintPlan.set("random_page_cost", 1.5).text).toBe("Set(random_page_cost 1.5)");
  });
});

describe("pg_duckdb", () => {
  it.effect("selects from a Parquet file as a typed table", () =>
    run(
      Effect.gen(function* () {
        const trips = PgDuckdb.readParquet("s3://bucket/trips/*.parquet", "t", {
          vendor: Column.text(),
          fare: Column.doublePrecision(),
        });
        // With one database, a reader runs there.
        const db = yield* Client.make(Database.make("app", events));
        const preview = db.select({ vendor: trips.vendor, fare: trips.fare }).from(trips).toSQL();
        expect(preview.sql).toBe(
          `SELECT ("t"['vendor'])::text AS "c0", ("t"['fare'])::double precision AS "c1" FROM read_parquet('s3://bucket/trips/*.parquet') AS "t"`,
        );
      }),
    ),
  );
});

describe("wal2json", () => {
  it("passes options as wal2json's", () => {
    expect(
      Wal2json.pluginOptions({
        tables: [docs, "audit.log entries"],
        actions: ["insert", "update"],
        transactions: false,
      }),
    ).toEqual([
      ["format-version", "2"],
      ["add-tables", "*.docs,audit.log entries"],
      ["actions", "insert,update"],
      ["include-transaction", "false"],
    ]);
  });

  it("matches a change to a table by its name, qualified or not", () => {
    const insert = Schema.decodeSync(Wal2json.Insert)({
      action: "I",
      schema: "public",
      table: "docs",
      columns: [],
    });
    expect(Wal2json.isFor(insert, docs)).toBe(true);
    expect(Wal2json.isFor(insert, "docs")).toBe(true);
    expect(Wal2json.isFor(insert, "public.docs")).toBe(true);
    expect(Wal2json.isFor(insert, "audit.docs")).toBe(false);
    expect(Wal2json.isFor(insert, events)).toBe(false);
    // A table in another schema matches only a change in that schema.
    const archived = PgSchema.make("archive").table("docs", { id: Column.integer() });
    expect(Wal2json.isFor(insert, archived)).toBe(false);
    // A transaction's begin and commit are for no table.
    const begin = Schema.decodeSync(Wal2json.Begin)({ action: "B" });
    expect(Wal2json.isFor(begin, docs)).toBe(false);
  });
});
