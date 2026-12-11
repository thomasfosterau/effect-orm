import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgliteClient } from "@effect/sql-pglite";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { applyMigrations, MigrationError, type SqlExecutor } from "@alchemy.run/sql/Migrations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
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
import { LibSQL } from "../src/LibSQL.ts";
import { Generate, SchemaProvider, SchemaResource, type SchemaProps } from "../src/index.ts";

// ---------------------------------------------------------------------------
// Declarations: version 1, then version 2 with one more column
// ---------------------------------------------------------------------------

const pgV1 = (() => {
  const users = Table.make("users", {
    id: Pg.integer().autoIncrement(),
    name: Pg.text(),
    active: Pg.boolean().default(true),
  });
  const activeUsers = View.make("active_users", (q) =>
    q.select({ id: users.id, name: users.name }).from(users).where(eq(users.active, true)),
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
  activeUsers: View.make("active_users", (q) =>
    q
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
): Generate.GenerateOptions => ({
  database: database.name,
  dialect,
  snapshot: Snapshot.fromDatabase(
    database,
    dialect === "postgres" ? Dialect.postgres : Dialect.sqlite,
  ),
  out,
  allowDestructive,
});

/** Run with a fresh temporary migrations folder. */
const run = <A, E, R>(
  f: (out: string) => Effect.Effect<A, E, R>,
  /** Provides `R`, besides the file system. */
  layer?: Layer.Layer<any, any>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "effect-orm-alchemy-" });
      return yield* f(path.join(dir, "migrations"));
    }).pipe(
      Effect.scoped,
      Effect.provide(layer ? Layer.merge(NodeServices.layer, layer) : NodeServices.layer),
    ) as Effect.Effect<A, E>,
  );

const readFile = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file));

/** Alchemy's migration runner, over the `SqlClient` in the environment. */
const applyWithAlchemy = (out: string, dialect: "postgres" | "sqlite") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fail = (cause: unknown) => new MigrationError({ message: String(cause), cause });
    const executor: SqlExecutor = {
      dialect,
      query: (q, params) =>
        sql.unsafe<Record<string, unknown>>(q, params).withoutTransform.pipe(
          Effect.map((rows) => [...rows]),
          Effect.mapError(fail),
        ),
      batch: (statements) =>
        sql
          .withTransaction(Effect.forEach(statements, (s) => sql.unsafe(s), { discard: true }))
          .pipe(Effect.mapError(fail)),
    };
    yield* applyMigrations({ resolved: { dir: out, table: "__alchemy_migrations" }, executor });
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Generate", () => {
  it("writes the first migration, then nothing while the declaration is unchanged", () =>
    run((out) =>
      Effect.gen(function* () {
        const first = yield* Generate.generate(options(pgV1, "postgres", out));
        expect(first.written).toMatch(/^\d{14}_app$/);
        expect(first.migrations).toEqual([first.written]);

        const sql = yield* readFile(`${out}/${first.written}/migration.sql`);
        expect(sql.split(`\n${Generate.statementBreakpoint}\n`)).toEqual([
          `CREATE TABLE "users" (\n  "id" integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,\n  "name" text NOT NULL,\n  "active" boolean NOT NULL DEFAULT TRUE\n);`,
          `CREATE VIEW "active_users" AS SELECT "users"."id" AS "id", "users"."name" AS "name" FROM "users" WHERE "users"."active" = TRUE;`,
          `CREATE INDEX "users_name_idx" ON "users" ("name");\n`,
        ]);

        const again = yield* Generate.generate(options(pgV1, "postgres", out));
        expect(again.written).toBeUndefined();
        expect(again.migrations).toEqual(first.migrations);
        expect(again.snapshotHash).toBe(first.snapshotHash);
        expect((yield* Generate.readLatestSnapshot(out)).hash).toBe(first.snapshotHash);
      }),
    ));

  it("writes the next migration after the newest one, even within the same second", () =>
    run((out) =>
      Effect.gen(function* () {
        const first = yield* Generate.generate(options(pgV1, "postgres", out));
        const pending = yield* Generate.pending(options(pgV2, "postgres", out));
        expect(pending.changes.map(Snapshot.describe)).toEqual(["add column users.email"]);

        const second = yield* Generate.generate(options(pgV2, "postgres", out));
        expect(second.migrations).toEqual([first.written, second.written]);
        expect(second.written! > first.written!).toBe(true);
        expect(yield* readFile(`${out}/${second.written}/migration.sql`)).toBe(
          `ALTER TABLE "users" ADD COLUMN "email" text;\n`,
        );
        expect(second.snapshotHash).not.toBe(first.snapshotHash);
      }),
    ));

  it("refuses destructive migrations unless allowed", () =>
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
    ));

  it("writes Postgres migrations that Alchemy's runner applies", () =>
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
          expect(yield* db.select().from(pgUsersV2)).toEqual([
            { id: 1, name: "Ada", active: true, email: "ada@example.com" },
          ]);
          const sql = yield* SqlClient.SqlClient;
          expect(
            yield* sql<{ name: string }>`SELECT name FROM __alchemy_migrations ORDER BY name`,
          ).toHaveLength(2);
        }),
      PgliteClient.layer(),
    ));

  it("writes SQLite migrations, table rebuilds included, that Alchemy's runner applies", () =>
    run(
      (out) =>
        Effect.gen(function* () {
          yield* Generate.generate(options(liteV1, "sqlite", out));
          yield* applyWithAlchemy(out, "sqlite");
          const v1 = yield* Client.make(liteV1);
          yield* v1.insert(liteUsersV1).values({ name: "Ada" });

          const second = yield* Generate.generate(options(liteV2, "sqlite", out));
          const sql = yield* readFile(`${out}/${second.written}/migration.sql`);
          expect(sql).toContain(`CREATE TABLE "__new_users"`);
          expect(sql).toContain(`CREATE INDEX "users_name_idx"`);
          yield* applyWithAlchemy(out, "sqlite");

          const v2 = yield* Client.make(liteV2);
          expect(yield* v2.select().from(liteUsersV2)).toEqual([
            { id: 1, name: "Ada", score: 0, nickname: "anon" },
          ]);
        }),
      SqliteClient.layer({ filename: ":memory:" }),
    ));
});

describe("EffectOrm.Schema provider", () => {
  const session = { note: () => Effect.void } as any;
  const base = { id: "app-schema", fqn: "app-schema", instanceId: "1" };

  it("updates only when there is a migration to write, and writes it on reconcile", () =>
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
          } as any);
          expect(created.out).toBe(relativeOut);
          expect(created.migrations).toHaveLength(1);

          const read = yield* provider.read!({ ...base, olds: props(pgV1), output: created });
          expect(read).toEqual(created);

          const unchanged = yield* provider.diff!({
            ...base,
            olds: props(pgV1),
            news: props(pgV1),
            output: created,
            oldBindings: [],
            newBindings: [],
          });
          expect(unchanged).toBeUndefined();

          const changed = yield* provider.diff!({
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
          } as any);
          expect(updated.migrations).toHaveLength(2);
          expect(updated.snapshotHash).not.toBe(created.snapshotHash);
        }),
      SchemaProvider().pipe(Layer.provide(NodeServices.layer)),
    ));
});

describe("LibSQL binding", () => {
  it("opens a client for a declared database", () =>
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
    ));
});
