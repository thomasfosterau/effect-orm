import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { MutableRow, Row } from "@thomasfosterau/effect-orm/internal/row";
import * as Predicate from "effect/Predicate";
import { plain } from "./plain.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgliteClient } from "@effect/sql-pglite";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { applyMigrations, MigrationError, type SqlExecutor } from "@alchemy.run/sql/Migrations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { Report } from "alchemy";
import { describe, expect } from "vite-plus/test";
import {
  Client,
  Database,
  Dialect,
  eq,
  Index,
  Snapshot,
  Table,
  View,
} from "@thomasfosterau/effect-orm";
import { Column as Pg } from "@thomasfosterau/effect-orm-pg";
import { Column as Lite } from "@thomasfosterau/effect-orm-sqlite";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import { LibSQL } from "../src/LibSQL.ts";
import { Generate, SchemaProvider, SchemaResource, type SchemaProps } from "../src/index.ts";

const folder = (result: { readonly written: Option.Option<string> }): string =>
  Option.getOrElse(result.written, () => "");

// ---------------------------------------------------------------------------
// Declarations: version 1, then version 2 with one more column
// ---------------------------------------------------------------------------

const pgV1 = (() => {
  const users = Table.make("users", {
    id: Pg.integer().autoIncrement(),
    name: Pg.text(),
    active: Pg.boolean().default(true),
  });
  const activeUsers = View.make("active_users", (queryBuilders) =>
    queryBuilders
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(eq(users.active, true)),
  );
  return Database.make("app", {
    users,
    activeUsers,
    usersByName: Index.make("users_name_idx", users, [users.name]),
  });
})();

const pgUsersV2 = Table.make("users", {
  id: Pg.integer().autoIncrement(),
  name: Pg.text(),
  active: Pg.boolean().default(true),
  email: Pg.text().nullable(),
});
const pgV2 = Database.make("app", {
  users: pgUsersV2,
  activeUsers: View.make("active_users", (queryBuilders) =>
    queryBuilders
      .select({ id: pgUsersV2.id, name: pgUsersV2.name })
      .from(pgUsersV2)
      .where(eq(pgUsersV2.active, true)),
  ),
  usersByName: Index.make("users_name_idx", pgUsersV2, [pgUsersV2.name]),
});

const pgDropped = Database.make("app", {
  users: Table.make("users", { id: Pg.integer().autoIncrement(), name: Pg.text() }),
});

const liteUsersV1 = Table.make("users", {
  id: Lite.integer().autoIncrement(),
  name: Lite.text(),
});
const liteV1 = Database.make("app", {
  users: liteUsersV1,
  usersByName: Index.make("users_name_idx", liteUsersV1, [liteUsersV1.name]),
});
// A NOT NULL column without a default: SQLite has to rebuild the table.
const liteUsersV2 = Table.make("users", {
  id: Lite.integer().autoIncrement(),
  name: Lite.text(),
  score: Lite.integer().default(0),
  nickname: Lite.text().defaultSql("'anon'"),
});
const liteV2 = Database.make("app", {
  users: liteUsersV2,
  usersByName: Index.make("users_name_idx", liteUsersV2, [liteUsersV2.name]),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const options = (
  database: Database.AnyDatabase,
  dialect: Generate.Dialect,
  out: string,
  allowDestructive?: boolean,
): Generate.GenerateOptions => {
  const generate: Generate.GenerateOptions = {
    database: database.name,
    dialect,
    snapshot: Snapshot.fromDatabase(
      database,
      dialect === "postgres" ? Dialect.postgres : Dialect.sqlite,
    ),
    out,
  };
  return allowDestructive === undefined ? generate : { ...generate, allowDestructive };
};

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "effect-orm-alchemy-" }),
);

type Run<A, E, R> = Effect.Effect<
  A,
  E | Effect.Error<typeof tempDir>,
  Exclude<R, FileSystem.FileSystem | Path.Path | Scope.Scope>
>;

/** Run with a fresh temporary migrations folder; `layer` provides what the test needs besides the file system. */
function run<A, E, R>(f: (out: string) => Effect.Effect<A, E, R>): Run<A, E, R>;
function run<A, E, R, ROut, LE>(
  f: (out: string) => Effect.Effect<A, E, R>,
  layer: Layer.Layer<ROut, LE>,
): Run<A, E | LE, Exclude<R, ROut>>;
function run<A, E, R, ROut, LE>(
  transform: (out: string) => Effect.Effect<A, E, R>,
  layer?: Layer.Layer<ROut, LE>,
) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const dir = yield* tempDir;
    return yield* transform(path.join(dir, "migrations"));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layer === undefined ? NodeServices.layer : Layer.merge(NodeServices.layer, layer),
    ),
  );
}

const readFile = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file));

const fail = (cause: unknown) => new MigrationError({ message: String(cause), cause });

/** Alchemy's migration runner, over the `SqlClient` in the environment. */
const applyWithAlchemy = (out: string, dialect: "postgres" | "sqlite") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const executor: SqlExecutor = {
      dialect,
      query: (query, params) =>
        sql.unsafe<MutableRow>(query, params).withoutTransform.pipe(
          Effect.map((rows) => [...rows]),
          Effect.mapError(fail),
        ),
      batch: (statements) =>
        sql
          .withTransaction(
            Effect.forEach(statements, (statement) => sql.unsafe(statement), {
              concurrency: 1,
              discard: true,
            }),
          )
          .pipe(Effect.mapError(fail)),
    };
    yield* applyMigrations({ resolved: { dir: out, table: "__alchemy_migrations" }, executor });
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const sharesLedger = <E>(
  dialect: Generate.Dialect,
  versions: readonly [Database.AnyDatabase, Database.AnyDatabase, Database.AnyDatabase],
  client: Layer.Layer<SqlClient.SqlClient, E>,
) =>
  it.live(`shares applyFolder's ledger with Alchemy's runner (${dialect})`, () =>
    run(
      (out) =>
        Effect.gen(function* () {
          const [first, second, third] = versions;
          const next = (database: Database.AnyDatabase) =>
            Generate.generate(options(database, dialect, out, true));
          const applyFolder = MigrationFiles.applyFolder(out, { ledger: true });
          yield* next(first);
          expect(yield* applyFolder).toBe(1);
          // Alchemy skips the first migration and applies the second.
          yield* next(second);
          yield* applyWithAlchemy(out, dialect);
          // applyFolder skips both and applies the third.
          yield* next(third);
          expect(yield* applyFolder).toBe(1);
          yield* applyWithAlchemy(out, dialect);
          expect(yield* applyFolder).toBe(0);
        }),
      client,
    ),
  );

describe("Generate", () => {
  it.live("writes the first migration, then nothing while the declaration is unchanged", () =>
    run((out) =>
      Effect.gen(function* () {
        const first = yield* Generate.generate(options(pgV1, "postgres", out));
        expect(folder(first)).toMatch(/^\d{14}_app$/);
        expect(first.migrations).toEqual([folder(first)]);

        const sql = yield* readFile(`${out}/${folder(first)}/migration.sql`);
        expect(sql.split(`\n${Generate.statementBreakpoint}\n`)).toEqual([
          `CREATE TABLE "users" (\n  "id" integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,\n  "name" text NOT NULL,\n  "active" boolean NOT NULL DEFAULT TRUE\n);`,
          `CREATE VIEW "active_users" AS SELECT "users"."id" AS "id", "users"."name" AS "name" FROM "users" WHERE "users"."active" = TRUE;`,
          `CREATE INDEX "users_name_idx" ON "users" ("name");\n`,
        ]);

        const again = yield* Generate.generate(options(pgV1, "postgres", out));
        expect(Option.isNone(again.written)).toBe(true);
        expect(again.migrations).toEqual(first.migrations);
        expect(again.snapshotHash).toBe(first.snapshotHash);
        expect((yield* Generate.readLatestSnapshot(out)).hash).toBe(first.snapshotHash);
      }),
    ),
  );

  it.live("writes the next migration after the newest one, even within the same second", () =>
    run((out) =>
      Effect.gen(function* () {
        const first = yield* Generate.generate(options(pgV1, "postgres", out));
        const pending = yield* Generate.pending(options(pgV2, "postgres", out));
        expect(pending.changes.map(Snapshot.describe)).toEqual(["add column users.email"]);

        const second = yield* Generate.generate(options(pgV2, "postgres", out));
        expect(second.migrations).toEqual([folder(first), folder(second)]);
        expect(folder(second) > folder(first)).toBe(true);
        expect(yield* readFile(`${out}/${folder(second)}/migration.sql`)).toBe(
          `ALTER TABLE "users" ADD COLUMN "email" text;\n`,
        );
        expect(second.snapshotHash).not.toBe(first.snapshotHash);
      }),
    ),
  );

  it.live("refuses destructive migrations unless allowed", () =>
    run((out) =>
      Effect.gen(function* () {
        yield* Generate.generate(options(pgV1, "postgres", out));
        const refused = yield* Effect.flip(Generate.generate(options(pgDropped, "postgres", out)));
        expect(refused._tag).toBe("DestructiveMigrationError");
        expect(refused.message).toContain("drop column users.active");
        expect(yield* Generate.listMigrations(out)).toHaveLength(1);

        const allowed = yield* Generate.generate(options(pgDropped, "postgres", out, true));
        expect(allowed.migrations).toHaveLength(2);
      }),
    ),
  );

  it.live("writes Postgres migrations that Alchemy's runner applies", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          yield* Generate.generate(options(pgV1, "postgres", out));
          yield* applyWithAlchemy(out, "postgres");
          yield* Generate.generate(options(pgV2, "postgres", out));
          yield* applyWithAlchemy(out, "postgres");
          // Applied migrations are skipped.
          yield* applyWithAlchemy(out, "postgres");

          const db = yield* Client.make(pgV2);
          yield* db.insert(pgUsersV2).values({ name: "Ada", email: "ada@example.com" });
          expect(plain(yield* db.select().from(pgUsersV2))).toEqual([
            { id: 1, name: "Ada", active: true, email: "ada@example.com" },
          ]);
          const sql = yield* SqlClient.SqlClient;
          expect(
            yield* sql<{ name: string }>`SELECT name FROM __alchemy_migrations ORDER BY name`,
          ).toHaveLength(2);
        }),
      PgliteClient.layer(),
    ),
  );

  it.live("writes SQLite migrations, table rebuilds included, that Alchemy's runner applies", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          yield* Generate.generate(options(liteV1, "sqlite", out));
          yield* applyWithAlchemy(out, "sqlite");
          const v1 = yield* Client.make(liteV1);
          yield* v1.insert(liteUsersV1).values({ name: "Ada" });

          const second = yield* Generate.generate(options(liteV2, "sqlite", out));
          const sql = yield* readFile(`${out}/${folder(second)}/migration.sql`);
          expect(sql).toContain(`CREATE TABLE "__new_users"`);
          expect(sql).toContain(`CREATE INDEX "users_name_idx"`);
          yield* applyWithAlchemy(out, "sqlite");

          const v2 = yield* Client.make(liteV2);
          expect(yield* v2.select().from(liteUsersV2)).toEqual([
            { id: 1, name: "Ada", score: 0, nickname: "anon" },
          ]);
        }),
      SqliteClient.layer({ filename: ":memory:" }),
    ),
  );

  sharesLedger("postgres", [pgV1, pgV2, pgV1], PgliteClient.layer());
  sharesLedger("sqlite", [liteV1, liteV2, liteV1], SqliteClient.layer({ filename: ":memory:" }));
});

// A folder drizzle-kit 1.0 wrote for the same schema as `pgV1`.
const drizzleColumn = (name: string, type: string, extra: Row = {}) => ({
  entityType: "columns",
  schema: "public",
  table: "users",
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
const writeDrizzleKitFolder = (out: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const write = (dir: string, sql: string, snapshot: unknown) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(`${out}/${dir}`, { recursive: true });
        yield* fs.writeFileString(`${out}/${dir}/migration.sql`, sql);
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(snapshot);
        yield* fs.writeFileString(`${out}/${dir}/snapshot.json`, json);
      });
    yield* write(
      "20260101000000_init",
      `CREATE TABLE "users" ("id" integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY, "name" text NOT NULL);`,
      {
        version: "9",
        dialect: "postgres",
        type: "base",
        id: "a",
        prevIds: ["00000000-0000-0000-0000-000000000000"],
        footprints: [],
        ddl: [
          { entityType: "tables", schema: "public", name: "users", isRlsEnabled: false },
          drizzleColumn("id", "integer", { identity: { name: "users_id_seq", type: "byDefault" } }),
          drizzleColumn("name", "text"),
          {
            entityType: "pks",
            schema: "public",
            table: "users",
            name: "users_pkey",
            columns: ["id"],
            nameExplicit: false,
          },
        ],
      },
    );
    yield* write(
      "20260102000000_active",
      [
        `ALTER TABLE "users" ADD COLUMN "active" boolean DEFAULT true NOT NULL;`,
        `CREATE INDEX "users_name_idx" ON "users" ("name");`,
        `CREATE VIEW "active_users" AS (select "id", "name" from "users" where "active" = true);`,
      ].join(`\n${Generate.statementBreakpoint}\n`),
      {
        version: "9",
        dialect: "postgres",
        type: "diff",
        id: "b",
        prevIds: ["a"],
        footprints: [],
        deltas: [
          { op: "create", row: drizzleColumn("active", "boolean", { default: "true" }) },
          {
            op: "create",
            row: {
              entityType: "indexes",
              schema: "public",
              table: "users",
              name: "users_name_idx",
              nameExplicit: true,
              columns: [
                { value: "name", isExpression: false, asc: true, nullsFirst: false, opclass: null },
              ],
              isUnique: false,
              where: null,
              with: "",
              method: "btree",
            },
          },
          {
            op: "create",
            row: {
              entityType: "views",
              schema: "public",
              name: "active_users",
              definition: "select 1",
              materialized: false,
            },
          },
        ],
      },
    );
  });

describe("Generate.baseline", () => {
  it.live("takes a drizzle-kit folder over: the next migration holds only the next change", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          yield* writeDrizzleKitFolder(out);
          const refused = yield* Effect.flip(Generate.pending(options(pgV1, "postgres", out)));
          expect(refused._tag).toBe("DrizzleKitFolderError");
          expect(yield* Generate.needsBaseline(out)).toBe(true);

          const baselined = yield* Generate.baseline({
            database: "app",
            snapshot: options(pgV1, "postgres", out).snapshot,
            out,
          });
          expect(folder(baselined)).toMatch(/^\d{14}_app_baseline$/);
          expect(Option.getOrUndefined(baselined.comparison)).toEqual({
            differences: [],
            unchecked: ["views (active_users): bodies are not compared"],
          });
          expect(yield* Generate.needsBaseline(out)).toBe(false);
          expect((yield* Generate.pending(options(pgV1, "postgres", out))).changes).toEqual([]);
          const again = yield* Generate.baseline({
            database: "app",
            snapshot: options(pgV1, "postgres", out).snapshot,
            out,
          });
          expect(Option.isNone(again.written)).toBe(true);

          const next = yield* Generate.generate(options(pgV2, "postgres", out));
          expect(yield* readFile(`${out}/${folder(next)}/migration.sql`)).toBe(
            `ALTER TABLE "users" ADD COLUMN "email" text;\n`,
          );
          expect(next.migrations).toHaveLength(4);

          // Alchemy applies drizzle-kit's migrations, the baseline and the next one.
          yield* applyWithAlchemy(out, "postgres");
          const sql = yield* SqlClient.SqlClient;
          const applied = yield* sql<{
            name: string;
          }>`SELECT name FROM __alchemy_migrations ORDER BY name`;
          expect(applied.map((result) => result.name)).toEqual(next.migrations);
          const db = yield* Client.make(pgV2);
          yield* db.insert(pgUsersV2).values({ name: "Ada", email: "ada@example.com" });
          expect(yield* db.select({ name: pgUsersV2.name }).from(pgUsersV2)).toEqual([
            { name: "Ada" },
          ]);
        }),
      PgliteClient.layer(),
    ),
  );

  it.live("refuses a declaration that does not match, unless forced", () =>
    run((out) =>
      Effect.gen(function* () {
        yield* writeDrizzleKitFolder(out);
        const snapshot = options(pgV2, "postgres", out).snapshot;
        const refused = yield* Effect.flip(Generate.baseline({ database: "app", snapshot, out }));
        expect(refused._tag).toBe("BaselineMismatchError");
        expect(refused.message).toContain("column users.email: declared, but not in the database");
        expect(yield* Generate.listMigrations(out)).toHaveLength(2);

        const forced = yield* Generate.baseline({ database: "app", snapshot, out, force: true });
        expect(Option.isSome(forced.written)).toBe(true);
        expect(Option.getOrUndefined(forced.comparison)?.differences).toHaveLength(1);
      }),
    ),
  );
});

const problems = (error: Effect.Error<ReturnType<typeof Generate.check>>) => {
  expect(error._tag).toBe("MigrationCheckError");
  return Predicate.isTagged(error, "MigrationCheckError") ? error.problems : [];
};

describe("Generate.check", () => {
  const pgV3 = (() => {
    const users = Table.make("users", {
      id: Pg.integer().autoIncrement(),
      name: Pg.text(),
      active: Pg.boolean().default(true),
      role: Pg.text().default("user"),
    });
    return Database.make("app", {
      users,
      usersByName: Index.make("users_name_idx", users, [users.name]),
    });
  })();

  it.live("passes while every change has its migration, and fails on one without", () =>
    run((out) =>
      Effect.gen(function* () {
        yield* Generate.generate(options(pgV1, "postgres", out));
        yield* Generate.check(options(pgV1, "postgres", out));
        const failed = yield* Effect.flip(Generate.check(options(pgV2, "postgres", out)));
        expect(problems(failed)).toEqual([
          "the declaration has changes without a migration: add column users.email. Generate it",
        ]);
        yield* Generate.generate(options(pgV2, "postgres", out));
        yield* Generate.check(options(pgV2, "postgres", out));
      }),
    ),
  );

  it.live("finds a migration generated on a branch that missed another branch's migration", () =>
    run((out) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* Generate.generate(options(pgV1, "postgres", out));
        // Two branches off the first migration, each adding one.
        const firstGenerateResult = yield* Generate.generate(options(pgV2, "postgres", out));
        const aFiles = {
          sql: yield* readFile(`${out}/${folder(firstGenerateResult)}/migration.sql`),
          snapshot: yield* readFile(`${out}/${folder(firstGenerateResult)}/snapshot.json`),
        };
        yield* fs.remove(`${out}/${folder(firstGenerateResult)}`, { recursive: true });
        const secondGenerateResult = yield* Generate.generate(options(pgV3, "postgres", out));
        // Merging both branches: a's folder comes back, ordered before b's.
        const aDir = `${folder(secondGenerateResult).slice(0, 14)}_a`;
        yield* fs.makeDirectory(`${out}/${aDir}`);
        yield* fs.writeFileString(`${out}/${aDir}/migration.sql`, aFiles.sql);
        yield* fs.writeFileString(`${out}/${aDir}/snapshot.json`, aFiles.snapshot);

        const failed = yield* Effect.flip(Generate.check(options(pgV3, "postgres", out)));
        expect(problems(failed)).toEqual([
          `${folder(secondGenerateResult)}: generated from another snapshot than ${aDir}'s, so it misses changes (two branches each added a migration). Delete it and generate it again`,
        ]);
      }),
    ),
  );

  it.live("flags a drizzle-kit folder that is not taken over yet", () =>
    run((out) =>
      Effect.gen(function* () {
        yield* writeDrizzleKitFolder(out);
        const failed = yield* Effect.flip(Generate.check(options(pgV1, "postgres", out)));
        expect(problems(failed)).toEqual([
          "20260102000000_active: the newest snapshot is drizzle-kit's; baseline the folder first",
        ]);
        yield* Generate.baseline({
          database: "app",
          snapshot: options(pgV1, "postgres", out).snapshot,
          out,
        });
        yield* Generate.check(options(pgV1, "postgres", out));
      }),
    ),
  );
});

describe("Generate.custom", () => {
  it.live("writes an empty migration that runs after the schema and leaves the diff alone", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          const refused = yield* Effect.flip(Generate.custom({ out, name: "seed" }));
          expect(refused.message).toContain("no migrations yet");

          const first = yield* Generate.generate(options(pgV1, "postgres", out));
          const seed = yield* Generate.custom({ out, name: "seed-users" });
          expect(seed).toMatch(/^\d{14}_seed-users$/);
          expect(seed > folder(first)).toBe(true);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            `${out}/${seed}/migration.sql`,
            `INSERT INTO "users" ("name") VALUES ('Ada');\n`,
          );
          yield* Generate.check(options(pgV1, "postgres", out));

          const next = yield* Generate.generate(options(pgV2, "postgres", out));
          expect(yield* readFile(`${out}/${folder(next)}/migration.sql`)).toBe(
            `ALTER TABLE "users" ADD COLUMN "email" text;\n`,
          );
          yield* Generate.check(options(pgV2, "postgres", out));

          yield* applyWithAlchemy(out, "postgres");
          const db = yield* Client.make(pgV2);
          expect(yield* db.select({ name: pgUsersV2.name }).from(pgUsersV2)).toEqual([
            { name: "Ada" },
          ]);
        }),
      PgliteClient.layer(),
    ),
  );
});

describe("EffectOrm.Schema provider", () => {
  const session = Report.noopSession;
  const base = { id: "app-schema", fqn: "app-schema", instanceId: "1" };

  it.live("updates only when there is a migration to write, and writes it on reconcile", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          const provider = yield* SchemaResource.Provider;
          const props = (database: Database.AnyDatabase): SchemaProps => ({
            database: database.name,
            dialect: "postgres",
            snapshot: Snapshot.fromDatabase(database, Dialect.postgres),
            out,
          });
          const path = yield* Path.Path;
          const relativeOut = path.relative(process.cwd(), out);

          const created = yield* provider.reconcile({
            ...base,
            news: props(pgV1),
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });
          expect(created.out).toBe(relativeOut);
          expect(created.migrations).toHaveLength(1);

          const read = yield* (yield* Effect.fromNullishOr(provider.read?.bind(provider)))({
            ...base,
            olds: props(pgV1),
            output: created,
          });
          expect(read).toEqual(created);

          const unchanged = yield* (yield* Effect.fromNullishOr(provider.diff?.bind(provider)))({
            ...base,
            olds: props(pgV1),
            news: props(pgV1),
            output: created,
            oldBindings: [],
            newBindings: [],
          });
          expect(unchanged).toBeUndefined();

          const changed = yield* (yield* Effect.fromNullishOr(provider.diff?.bind(provider)))({
            ...base,
            olds: props(pgV1),
            news: props(pgV2),
            output: created,
            oldBindings: [],
            newBindings: [],
          });
          expect(changed).toEqual({ action: "update" });

          const updated = yield* provider.reconcile({
            ...base,
            news: props(pgV2),
            olds: props(pgV1),
            output: created,
            session,
            bindings: [],
          });
          expect(updated.migrations).toHaveLength(2);
          expect(updated.snapshotHash).not.toBe(created.snapshotHash);
        }),
      SchemaProvider().pipe(Layer.provide(NodeServices.layer)),
    ),
  );

  it.live("baselines a drizzle-kit folder when asked, then generates as usual", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          yield* writeDrizzleKitFolder(out);
          const provider = yield* SchemaResource.Provider;
          const props = (baseline?: boolean): SchemaProps => {
            const schema: SchemaProps = {
              database: "app",
              dialect: "postgres",
              snapshot: Snapshot.fromDatabase(pgV1, Dialect.postgres),
              out,
            };
            return baseline === undefined ? schema : { ...schema, baseline };
          };
          const diff = (
            news: SchemaProps,
            output: Effect.Success<ReturnType<typeof provider.reconcile>>,
          ) =>
            Effect.flatMap(Effect.fromNullishOr(provider.diff?.bind(provider)), (diffFn) =>
              diffFn({ ...base, olds: news, news, output, oldBindings: [], newBindings: [] }),
            );

          const refused = yield* Effect.flip(
            provider.reconcile({
              ...base,
              news: props(),
              olds: undefined,
              output: undefined,
              session,
              bindings: [],
            }),
          );
          expect(refused._tag).toBe("DrizzleKitFolderError");

          const created = yield* provider.reconcile({
            ...base,
            news: props(true),
            olds: undefined,
            output: undefined,
            session,
            bindings: [],
          });
          expect(created.migrations).toHaveLength(3);
          expect(created.migrations[2]).toMatch(/_app_baseline$/);
          expect(yield* diff(props(true), created)).toBeUndefined();
        }),
      SchemaProvider().pipe(Layer.provide(NodeServices.layer)),
    ),
  );
});

describe("LibSQL binding", () => {
  it.live("opens a client for a declared database", () =>
    run((out) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(out, { recursive: true });
        const db = yield* LibSQL(liteV1, { url: `file:${out}/app.db` });
        yield* db.sql.unsafe(
          `CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
        );
        yield* db.insert(liteUsersV1).values({ name: "Ada" });
        expect(yield* db.select().from(liteUsersV1)).toEqual([{ id: 1, name: "Ada" }]);
      }),
    ),
  );
});
