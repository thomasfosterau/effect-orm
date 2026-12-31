import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { MutableRow } from "@thomasfosterau/effect-orm/internal/row";
import * as Array from "effect/Array";
import type * as HashSet from "effect/HashSet";
import * as Order from "effect/Order";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import {
  Constraint,
  Database,
  Dialect,
  eq,
  Index,
  Snapshot,
  sql,
} from "@thomasfosterau/effect-orm";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import { Column, DrizzleKit, Migrator, PgSchema } from "../src/index.ts";

const dir = (result: { readonly written: Option.Option<string> }): string =>
  Option.getOrElse(result.written, () => "");

// The website's case (issue #114): a `drizzle-kit generate --custom` folder
// whose SQL adds a partial unique index and a CHECK that no snapshot records.

const column = (name: string, type: string, extra: MutableRow = {}) => ({
  entityType: "columns",
  schema: "core",
  table: "node_version",
  name,
  type,
  typeSchema: null,
  notNull: true,
  dimensions: 0,
  default: null,
  generated: null,
  identity: null,
  ...extra,
});

const base = {
  version: "9",
  dialect: "postgres",
  type: "base",
  id: "a",
  prevIds: ["00000000-0000-0000-0000-000000000000"],
  footprints: [],
  ddl: [
    { entityType: "schemas", name: "core" },
    { entityType: "tables", schema: "core", name: "node_version", isRlsEnabled: false },
    column("id", "uuid"),
    column("version", "integer"),
    column("action", "text"),
    {
      entityType: "pks",
      schema: "core",
      table: "node_version",
      name: "node_version_pkey",
      columns: ["id", "version"],
      nameExplicit: false,
    },
  ],
};
const customSnapshot = {
  version: "10",
  dialect: "postgres",
  type: "diff",
  id: "b",
  prevIds: ["a"],
  footprints: [],
  deltas: [],
};
const customSql = `CREATE UNIQUE INDEX "node_version_single_create" ON "core"."node_version" ("id") WHERE "action" = 'create';
--> statement-breakpoint
ALTER TABLE "core"."node_version" ADD CONSTRAINT "valid_version" CHECK ("version" >= 0);
`;

const files: globalThis.Array<DrizzleKit.SnapshotFile> = [
  { folder: "20261201000000_init", snapshot: base, sql: 'CREATE SCHEMA "core";' },
  { folder: "20261202040350_node-version-invariants", snapshot: customSnapshot, sql: customSql },
];

const core = PgSchema.make("core");
const nodeVersion = core.table(
  "node_version",
  { id: Column.uuid(), version: Column.integer(), action: Column.text() },
  (table) => [
    Constraint.primaryKey({ columns: [table.id, table.version] }),
    Constraint.check("valid_version", sql`${table.version} >= 0`),
  ],
);
const website = Database.make("website", {
  nodeVersion,
  singleCreate: Index.make("node_version_single_create", nodeVersion, [nodeVersion.id], {
    unique: true,
    where: eq(nodeVersion.action, "create"),
  }),
});
const declared = Snapshot.fromDatabase(website, Dialect.postgres);

const names = (set: HashSet.HashSet<string>) => Array.sort([...set], Order.String);

describe("DrizzleKit custom migrations", () => {
  it("reads what a custom migration's SQL sets up", () => {
    const touches = DrizzleKit.touchedBy(
      `${customSql}
      /* more */ CREATE TABLE IF NOT EXISTS audit (id int);
      ALTER TABLE ONLY "Audit" ADD COLUMN at timestamptz, ALTER COLUMN "Id" SET NOT NULL;
      CREATE MATERIALIZED VIEW core.stats AS SELECT 1;
      ALTER TYPE mood ADD VALUE 'ok';`,
    );
    expect(names(touches.indexes)).toEqual(["core.node_version_single_create"]);
    expect(names(touches.constraintTables)).toEqual(["core.node_version"]);
    expect(names(touches.tables)).toEqual(["audit"]);
    expect(names(touches.columns)).toEqual(["Audit.Id", "Audit.at"]);
    expect(names(touches.views)).toEqual(["core.stats"]);
    expect(names(touches.enums)).toEqual(["mood"]);
  });

  it("lists what a custom migration set up as unchecked, not as differences", () => {
    const state = DrizzleKit.reconstruct(files);
    expect(state.custom?.map((customMigration) => customMigration.folder)).toEqual([
      "20261202040350_node-version-invariants",
    ]);
    const result = DrizzleKit.compare(declared, state);
    expect(result.differences).toEqual([]);
    expect(result.unchecked).toEqual([
      expect.stringMatching(
        /^check valid_version on core\.node_version: declared, but not in the database; drizzle-kit custom migration 20261202040350_node-version-invariants/,
      ),
      expect.stringMatching(
        /^index core\.node_version_single_create: declared, but not in the database; drizzle-kit custom migration 20261202040350_node-version-invariants/,
      ),
    ]);
  });

  it("still reports them without the custom folder, and other objects with it", () => {
    expect(
      DrizzleKit.compare(declared, DrizzleKit.reconstruct(files.slice(0, 1))).differences,
    ).toEqual([
      "check valid_version on core.node_version: declared, but not in the database",
      "index core.node_version_single_create: declared, but not in the database",
    ]);
    const more = Database.make("website", {
      nodeVersion,
      other: Index.make("node_version_action_idx", nodeVersion, [nodeVersion.action]),
    });
    expect(
      DrizzleKit.compare(
        Snapshot.fromDatabase(more, Dialect.postgres),
        DrizzleKit.reconstruct(files),
      ).differences,
    ).toEqual(["index core.node_version_action_idx: declared, but not in the database"]);
  });

  it("reads a custom snapshot that is a verbatim copy of the one before", () => {
    const copy: DrizzleKit.SnapshotFile = {
      folder: "20261202040350_node-version-invariants",
      snapshot: base,
      sql: customSql,
    };
    const state = DrizzleKit.reconstruct([Array.getUnsafe(files, 0), copy]);
    expect(state.id).toBe("a");
    expect(DrizzleKit.compare(declared, state).differences).toEqual([]);
  });

  it.live("is read from migration.sql when baselining a folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "effect-orm-custom-" });
      yield* Effect.forEach(
        files,
        (file) =>
          Effect.all(
            [
              fs.makeDirectory(path.join(out, file.folder)),
              fs.writeFileString(
                path.join(out, file.folder, "snapshot.json"),
                Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(file.snapshot),
              ),
              fs.writeFileString(path.join(out, file.folder, "migration.sql"), file.sql ?? ""),
            ],
            { concurrency: 1, discard: true },
          ),
        { concurrency: 1, discard: true },
      );
      const result = yield* MigrationFiles.baseline({
        database: "website",
        dialect: Migrator.dialect,
        snapshot: declared,
        out,
      });
      expect(dir(result)).toMatch(/_website_baseline$/);
      expect(Option.getOrUndefined(result.comparison)?.unchecked).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
