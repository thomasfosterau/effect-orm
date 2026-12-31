import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import {
  Client,
  Constraint,
  Database,
  eq,
  Index,
  Snapshot,
  sql as expression,
  Table,
} from "@thomasfosterau/effect-orm";
import { Column, Migrator, PgSchema, Trigger } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer()));

const objectsIn = (namespace: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql.unsafe<{ o: string }>(
        `SELECT 'table:' || tablename AS o FROM pg_tables WHERE schemaname = $1
         UNION ALL SELECT 'view:' || viewname FROM pg_views WHERE schemaname = $1
         UNION ALL SELECT 'index:' || indexname FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE '%\\_idx'
         UNION ALL SELECT 'type:' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typtype = 'e'
         UNION ALL SELECT 'function:' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1
         UNION ALL SELECT 'schema:' || nspname FROM pg_namespace WHERE nspname = $1
         ORDER BY 1`,
        [namespace],
      ).withoutTransform,
  ).pipe(Effect.map((rows) => rows.map((row) => row.o)));

const core = PgSchema.make("core");
const archive = PgSchema.make("archive");

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});

const nodeKind = core.enum("node_kind", ["block", "inline"]);

const nodes = core.table(
  "nodes",
  {
    id: Column.integer(),
    version: Column.integer().default(1),
    kind: Column.enumOf(nodeKind),
    ownerId: Column.integer()
      .named("owner_id")
      .references(() => users.id, { onDelete: "cascade" }),
    title: Column.text(),
    touched: Column.integer().default(0),
  },
  (table) => [Constraint.primaryKey({ columns: [table.id, table.version] })],
);

const edges = core.table(
  "edges",
  {
    fromId: Column.integer().named("from_id"),
    fromVersion: Column.integer().named("from_version"),
  },
  (table) => [
    Constraint.foreignKey({
      columns: [table.fromId, table.fromVersion],
      foreignColumns: [nodes.id, nodes.version],
      onDelete: "cascade",
    }),
  ],
);

const blocks = core.view("blocks", (queryBuilders) =>
  queryBuilders
    .select({ id: nodes.id, title: nodes.title, owner: users.name })
    .from(nodes)
    .innerJoin(users, eq(nodes.ownerId, users.id))
    .where(eq(nodes.kind, "block")),
);

const nodesByOwner = Index.make("nodes_owner_idx", nodes, [nodes.ownerId]);

const touch = core.triggerFunction(
  "touch",
  `BEGIN
  NEW.touched := OLD.touched + 1;
  RETURN NEW;
END`,
);
const nodesTouch = Trigger.make("nodes_touch", {
  table: nodes,
  timing: "BEFORE",
  events: ["UPDATE"],
  function: touch,
});

// A table with the same name as one in `core`, in another schema.
const archivedNodes = archive.table("nodes", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
});

const app = Database.make("app", {
  users,
  nodes,
  edges,
  blocks,
  nodesByOwner,
  nodesTouch,
  archivedNodes,
});

describe("Postgres schemas", () => {
  it.effect("a table in an sql fragment is written with its schema, an alias as its name", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const aliasResult = Table.alias(nodes, "n");
        const total = (source: typeof nodes | typeof aliasResult) =>
          expression`(SELECT count(*)::int FROM ${source})`.as(Schema.Int);
        yield* db.insert(users).values({ name: "Ada" });
        yield* db.insert(nodes).values({ id: 1, kind: "block", ownerId: 1, title: "a" });
        expect(yield* db.select({ total: total(nodes) }).from(users)).toEqual([{ total: 1 }]);
        expect(
          db
            .select({ whole: expression`to_jsonb(${aliasResult})`.as(Schema.Unknown) })
            .from(aliasResult)
            .toSQL().sql,
        ).toBe(`SELECT to_jsonb("n") AS "c0" FROM "core"."nodes" AS "n"`);
      }),
    ),
  );

  it.effect("creates each schema before what is in it, and qualifies every name", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(app);
        expect(plan.statements.map((statement) => statement.split("\n")[0])).toEqual([
          `CREATE TABLE "users" (`,
          `CREATE SCHEMA IF NOT EXISTS "core"`,
          `CREATE TYPE "core"."node_kind" AS ENUM ('block', 'inline')`,
          `CREATE TABLE "core"."nodes" (`,
          `CREATE TABLE "core"."edges" (`,
          expect.stringMatching(
            /^CREATE VIEW "core"."blocks" AS SELECT .* FROM "core"."nodes" INNER JOIN "users"/,
          ),
          `CREATE INDEX "nodes_owner_idx" ON "core"."nodes" ("owner_id")`,
          `CREATE OR REPLACE FUNCTION "core"."touch"() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $fn$`,
          `CREATE TRIGGER "nodes_touch" BEFORE UPDATE ON "core"."nodes" FOR EACH ROW EXECUTE FUNCTION "core"."touch"()`,
          `CREATE SCHEMA IF NOT EXISTS "archive"`,
          `CREATE TABLE "archive"."nodes" (`,
        ]);
        expect(plan.statements[3]).toContain(`"kind" "core"."node_kind" NOT NULL`);
        expect(plan.statements[3]).toContain(
          `"owner_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE`,
        );
        expect(plan.statements[4]).toContain(`REFERENCES "core"."nodes"("id", "version")`);
        expect(yield* objectsIn("core")).toEqual([
          "function:touch",
          "index:nodes_owner_idx",
          "schema:core",
          "table:edges",
          "table:nodes",
          "type:node_kind",
          "view:blocks",
        ]);
        expect(yield* objectsIn("archive")).toEqual(["schema:archive", "table:nodes"]);
        expect((yield* Migrator.apply(app)).changes).toEqual([]);
      }),
    ),
  );

  it.effect("runs queries against tables and views in a schema", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        const [ada] = yield* db.insert(users).values({ name: "Ada" }).returning();
        assert.isDefined(ada);
        yield* db.insert(nodes).values([
          { id: 1, kind: "block", ownerId: ada.id, title: "One" },
          { id: 2, kind: "inline", ownerId: ada.id, title: "Two" },
        ]);
        yield* db.insert(edges).values({ fromId: 1, fromVersion: 1 });
        yield* db.insert(archivedNodes).values({ id: 1, title: "Old" });

        expect(yield* db.select().from(blocks)).toEqual([{ id: 1, title: "One", owner: "Ada" }]);
        const [updated] = yield* db
          .update(nodes)
          .set({ title: "Uno" })
          .where(eq(nodes.id, 1))
          .returning({ title: nodes.title, touched: nodes.touched });
        expect(updated).toEqual({ title: "Uno", touched: 1 });
        // Same table name, other schema: each query reaches its own table.
        expect(yield* db.select({ title: archivedNodes.title }).from(archivedNodes)).toEqual([
          { title: "Old" },
        ]);
        yield* db.deleteFrom(users).where(eq(users.id, ada.id));
        expect(yield* db.select().from(nodes)).toEqual([]);
        expect(yield* db.select().from(edges)).toEqual([]);
        expect(yield* db.select().from(archivedNodes)).toHaveLength(1);
      }),
    ),
  );

  it.effect("drops a schema nothing uses any more, after its objects", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const v2 = Database.make("app", { users, nodes, edges, blocks, nodesByOwner, nodesTouch });
        const plan = yield* Migrator.apply(v2, { allowDestructive: true });
        expect(plan.statements).toEqual([
          `DROP TABLE "archive"."nodes"`,
          `DROP SCHEMA IF EXISTS "archive"`,
        ]);
        expect(yield* objectsIn("archive")).toEqual([]);
      }),
    ),
  );

  it.effect("creates a declared schema even while it is empty", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(Database.make("x", { archive }));
        expect(plan.statements).toEqual([`CREATE SCHEMA IF NOT EXISTS "archive"`]);
      }),
    ),
  );

  it("keeps namespaces through the stored snapshot", () => {
    const snapshot = Snapshot.fromDatabase(app, Migrator.renderer.dialect);
    const stored = Schema.decodeSync(Snapshot.SnapshotFromJson)(
      Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(snapshot),
    );
    expect(stored).toEqual(snapshot);
    expect(
      stored.objects.find(
        (objectSnapshot) => objectSnapshot.kind === "table" && objectSnapshot.name === "nodes",
      )?.namespace,
    ).toBe("core");
  });

  it("refuses the public schema", () => {
    expect(() => PgSchema.make("public")).toThrow("default schema");
  });
});
