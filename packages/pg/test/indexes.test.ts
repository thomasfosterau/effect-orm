import * as Array from "effect/Array";
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Database,
  Dialect,
  Index,
  Snapshot,
  sql,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column, MaterializedView, Migrator, PgSchema } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const indexdefs = (table: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sqlClient) =>
      sqlClient.unsafe<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename = $1 AND indexname LIKE '%\\_idx' ORDER BY indexname`,
        [table],
      ).withoutTransform,
  ).pipe(Effect.map((rows) => rows.map((row) => row.indexdef)));

const docColumns = () => ({
  id: Column.integer().primaryKey(),
  title: Column.text(),
  body: Column.jsonb(Schema.Struct({ tags: Schema.Array(Schema.String) })),
  publishedAt: Column.timestamp().named("published_at").nullable(),
});
const docs = Table.make("docs", docColumns());

const indexes = {
  recent: Index.make("docs_recent_idx", docs, [Index.key(docs.publishedAt).desc().nullsLast()]),
  prefix: Index.make("docs_title_prefix_idx", docs, [Index.key(docs.title).op("text_pattern_ops")]),
  body: Index.make("docs_body_idx", docs, [Index.key(docs.body).op("jsonb_path_ops")], {
    using: "gin",
  }),
  search: Index.make("docs_search_idx", docs, [sql`to_tsvector('english', ${docs.title})`], {
    using: "gin",
  }),
  byTitle: Index.make("docs_title_hash_idx", docs, [docs.title], {
    using: "hash",
    with: { fillfactor: 70 },
  }),
};

describe("Postgres index options", () => {
  it.effect("renders methods, operator classes, ordering, expressions and storage parameters", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(Database.make("app", { docs, ...indexes }));
        expect(plan.statements.slice(1)).toEqual([
          `CREATE INDEX "docs_recent_idx" ON "docs" ("published_at" DESC NULLS LAST)`,
          `CREATE INDEX "docs_title_prefix_idx" ON "docs" ("title" text_pattern_ops)`,
          `CREATE INDEX "docs_body_idx" ON "docs" USING gin ("body" jsonb_path_ops)`,
          `CREATE INDEX "docs_search_idx" ON "docs" USING gin ((to_tsvector('english', "title")))`,
          `CREATE INDEX "docs_title_hash_idx" ON "docs" USING hash ("title") WITH (fillfactor = 70)`,
        ]);
        expect(yield* indexdefs("docs")).toEqual([
          "CREATE INDEX docs_body_idx ON public.docs USING gin (body jsonb_path_ops)",
          "CREATE INDEX docs_recent_idx ON public.docs USING btree (published_at DESC NULLS LAST)",
          "CREATE INDEX docs_search_idx ON public.docs USING gin (to_tsvector('english'::regconfig, title))",
          "CREATE INDEX docs_title_hash_idx ON public.docs USING hash (title) WITH (fillfactor='70')",
          "CREATE INDEX docs_title_prefix_idx ON public.docs USING btree (title text_pattern_ops)",
        ]);
        expect((yield* Migrator.apply(Database.make("app", { docs, ...indexes }))).changes).toEqual(
          [],
        );

        // A changed operator class or ordering recreates the index.
        const v2 = Database.make("app", {
          docs,
          ...indexes,
          recent: Index.make("docs_recent_idx", docs, [Index.key(docs.publishedAt).asc()]),
        });
        expect((yield* Migrator.apply(v2)).statements).toEqual([
          `DROP INDEX IF EXISTS "docs_recent_idx"`,
          `CREATE INDEX "docs_recent_idx" ON "docs" ("published_at" ASC)`,
        ]);
      }),
    ),
  );

  it("keeps Postgres-only options out of SQLite", () => {
    const db = Database.make("app", { docs, body: indexes.body });
    expect(() => Snapshot.fromDatabase(db, Dialect.sqlite)).toThrow("USING is Postgres only");
    const ops = Database.make("app", { docs, prefix: indexes.prefix });
    expect(() => Snapshot.fromDatabase(ops, Dialect.sqlite)).toThrow(
      "an operator class is Postgres only",
    );
  });
});

const tagged = MaterializedView.make("tagged_docs", (queryBuilders) =>
  queryBuilders
    .select({ id: docs.id, title: docs.title })
    .from(docs)
    .where(sql`jsonb_array_length(${docs.body} -> 'tags') > 0`.as(Schema.Boolean)),
);
const taggedById = Index.make("tagged_docs_id_idx", tagged, [tagged.id], { unique: true });

describe("Postgres materialized views", () => {
  it.effect("creates one after its tables, indexes it, reads it and refreshes it", () =>
    run(
      Effect.gen(function* () {
        const app = Database.make("app", { tagged, taggedById, docs });
        const plan = yield* Migrator.apply(app);
        expect(
          plan.statements.map(
            (statement) => Array.getUnsafe(statement.split(" AS "), 0).split(" (")[0],
          ),
        ).toEqual([
          `CREATE TABLE "docs"`,
          `CREATE MATERIALIZED VIEW "tagged_docs"`,
          `CREATE UNIQUE INDEX "tagged_docs_id_idx" ON "tagged_docs"`,
        ]);
        expect((yield* Migrator.apply(app)).changes).toEqual([]);

        const db = yield* Client.make(app);
        yield* db.insert(docs).values([
          { id: 1, title: "One", body: { tags: ["a"] } },
          { id: 2, title: "Two", body: { tags: [] } },
        ]);
        // Not refreshed yet.
        expect(yield* db.select().from(tagged)).toEqual([]);
        yield* MaterializedView.refresh(tagged);
        expect(yield* db.select().from(tagged)).toEqual([{ id: 1, title: "One" }]);
      }),
    ),
  );

  it.effect("names its columns, and is computed afresh when inlined", () =>
    run(
      Effect.gen(function* () {
        const titles = MaterializedView.make(
          "doc_titles",
          (queryBuilders) =>
            queryBuilders.select({ docId: docs.id, docTitle: docs.title }).from(docs),
          { naming: "snake_case" },
        );
        const byId = Index.make("doc_titles_id_idx", titles, [titles.docId], { unique: true });
        const app = Database.make("app", { docs, titles, byId });
        const { statements } = yield* Migrator.apply(app);
        expect(statements).toContain(
          `CREATE UNIQUE INDEX "doc_titles_id_idx" ON "doc_titles" ("doc_id")`,
        );

        const db = yield* Client.make(app);
        yield* db.insert(docs).values({ id: 1, title: "One", body: { tags: [] } });
        const fresh = View.inline(titles, "fresh");
        expect(yield* db.select().from(titles)).toEqual([]);
        expect(yield* db.select().from(fresh)).toEqual([{ docId: 1, docTitle: "One" }]);
      }),
    ),
  );

  it.effect("is recreated, with its indexes, when a table it reads changes a column's type", () =>
    run(
      Effect.gen(function* () {
        const sales = Table.make("sales", {
          id: Column.integer().primaryKey(),
          amount: Column.integer(),
        });
        const totals = MaterializedView.make("sales_totals", (queryBuilders) =>
          queryBuilders.select({ id: sales.id, amount: sales.amount }).from(sales),
        );
        const totalsById = Index.make("sales_totals_idx", totals, [totals.id], { unique: true });
        yield* Migrator.apply(Database.make("app", { sales, totals, totalsById }));
        const db = yield* Client.make(Database.make("app", { sales, totals }));
        yield* db.insert(sales).values([
          { id: 1, amount: 5 },
          { id: 2, amount: 7 },
        ]);
        yield* MaterializedView.refresh(totals, { concurrently: true });
        expect(yield* db.select({ amount: totals.amount }).from(totals).orderBy(totals.id)).toEqual(
          [{ amount: 5 }, { amount: 7 }],
        );

        const sales2 = Table.make("sales", {
          id: Column.integer().primaryKey(),
          amount: Column.bigint(),
        });
        const totals2 = MaterializedView.make(
          "sales_totals",
          (queryBuilders) =>
            queryBuilders.select({ id: sales2.id, amount: sales2.amount }).from(sales2),
          { withNoData: true },
        );
        const totals2ById = Index.make("sales_totals_idx", totals2, [totals2.id], { unique: true });
        const plan = yield* Migrator.apply(
          Database.make("app", { sales: sales2, totals: totals2, totalsById: totals2ById }),
        );
        expect(
          plan.statements.map(
            (statement) => Array.getUnsafe(statement.split(" AS "), 0).split(" (")[0],
          ),
        ).toEqual([
          `DROP INDEX IF EXISTS "sales_totals_idx"`,
          `DROP MATERIALIZED VIEW IF EXISTS "sales_totals"`,
          `ALTER TABLE "sales" ALTER COLUMN "amount" TYPE bigint USING "amount"::bigint`,
          `CREATE MATERIALIZED VIEW "sales_totals"`,
          `CREATE UNIQUE INDEX "sales_totals_idx" ON "sales_totals"`,
        ]);
        expect(plan.statements[3]).toMatch(/ WITH NO DATA$/);
      }),
    ),
  );

  it.effect("lives in a schema too", () =>
    run(
      Effect.gen(function* () {
        const core = PgSchema.make("core");
        const items = core.table("items", { id: Column.integer().primaryKey() });
        const view = core.materializedView("item_ids", (queryBuilders) =>
          queryBuilders.select({ id: items.id }).from(items),
        );
        const plan = yield* Migrator.apply(Database.make("app", { items, view }));
        expect(plan.statements.at(-1)).toMatch(
          /^CREATE MATERIALIZED VIEW "core"."item_ids" AS SELECT .* FROM "core"."items"/,
        );
        yield* MaterializedView.refresh(view);
      }),
    ),
  );
});

// Never called: type checked only.
export const typeTests = (
  db: Client.Client<Database.Database<"app", { docs: typeof docs; tagged: typeof tagged }>>,
) => {
  db.select({ title: tagged.title }).from(tagged);
  // @ts-expect-error materialized views cannot be written to
  db.insert(tagged);
};
