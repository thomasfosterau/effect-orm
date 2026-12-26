import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgliteClient } from "@effect/sql-pglite";
import { Client, Database, Table } from "@thomasfosterau/effect-orm";
import * as MigrationFiles from "@thomasfosterau/effect-orm/MigrationFiles";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError, UnknownError, ConnectionError, UniqueViolation } from "effect/sql/SqlError";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Column, Migrator, Testing } from "../src/index.ts";

const users = Table.make("users", {
  id: Column.integer().primaryKey(),
  name: Column.text(),
});
const app = Database.make("app", { users });

const run = <A, E>(body: (db: Client.Client<typeof app>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* Migrator.apply(app);
    return yield* body(yield* Client.make(app));
  }).pipe(Effect.provide(PgliteClient.layer()));

describe("rolledBack", () => {
  it.live("returns the test's result and leaves nothing behind", () =>
    run((db) =>
      Effect.gen(function* () {
        const seen = yield* Testing.rolledBack(db)(
          Effect.gen(function* () {
            yield* db.insert(users).values({ id: 1, name: "Ada" });
            // A transaction the test opens is a savepoint that sees its writes.
            return yield* db.transaction(db.select().from(users));
          }),
        );
        expect(seen).toEqual([{ id: 1, name: "Ada" }]);
        expect(yield* db.select().from(users)).toEqual([]);
      }),
    ),
  );

  it.live("hands back the test's own failure, still rolling back", () =>
    run((db) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Testing.rolledBack(db)(
            db
              .insert(users)
              .values({ id: 1, name: "Ada" })
              .pipe(Effect.andThen(Effect.fail("boom"))),
          ),
        );
        expect(exit).toStrictEqual(Exit.fail("boom"));
        expect(yield* db.select().from(users)).toEqual([]);
      }),
    ),
  );
});

describe("attempt", () => {
  it.live("confines a failed write to a savepoint", () =>
    run((db) =>
      Testing.rolledBack(db)(
        Effect.gen(function* () {
          yield* db.insert(users).values({ id: 1, name: "Ada" });
          const duplicate = yield* Testing.attempt(db)(
            db.insert(users).values({ id: 1, name: "Grace" }),
          );
          expect(Exit.isFailure(duplicate)).toBe(true);
          // The enclosing transaction is still usable.
          expect(yield* db.select().from(users)).toEqual([{ id: 1, name: "Ada" }]);
        }),
      ),
    ),
  );
});

const error = (reason: SqlError["reason"]) => new SqlError({ reason });

describe("isRetryableConnectFailure", () => {
  it("retries connection failures and leaves a test's own errors alone", () => {
    expect(Testing.isRetryableConnectFailure(error(new ConnectionError({ cause: "reset" })))).toBe(
      true,
    );
    expect(
      Testing.isRetryableConnectFailure(
        error(new UnknownError({ cause: "timeout", operation: "acquireConnection" })),
      ),
    ).toBe(true);
    expect(
      Testing.isRetryableConnectFailure(
        error(
          new UniqueViolation({ cause: "dup", operation: "execute", constraint: "users_pkey" }),
        ),
      ),
    ).toBe(false);
    expect(Testing.isRetryableConnectFailure("x")).toBe(false);
  });
});

describe("MigrationFiles.applyFolder", () => {
  /** A folder of migrations, and how to add one. */
  const folder = Effect.fn("folder")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const out = yield* fs.makeTempDirectoryScoped();

    const write = (dir: string, text: string) =>
      fs
        .makeDirectory(path.join(out, dir), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(out, dir, "migration.sql"), text)));
    return {
      out,
      write,
      remove: (dir: string) => fs.remove(path.join(out, dir), { recursive: true }),
    };
  });

  it.live("keeps a ledger, and refuses a folder that no longer matches it", () =>
    Effect.gen(function* () {
      const { out, remove, write } = yield* folder();
      const sql = yield* SqlClient.SqlClient;
      const apply = MigrationFiles.applyFolder(out, { ledger: true });
      yield* write("20260101000000_app", `CREATE TABLE "a" ("id" integer);`);
      expect(yield* apply).toBe(1);
      expect(yield* apply).toBe(0);
      yield* write("20260103000000_app", `CREATE TABLE "b" ("id" integer);`);
      expect(yield* apply).toBe(1);

      // A migration that fails leaves neither its changes nor its record.
      const broken = "20260104000000_app";
      yield* write(broken, `CREATE TABLE "c" ("id" integer);\n--> statement-breakpoint\nnonsense;`);
      expect(yield* Effect.flip(apply)).toMatchObject({ migration: broken });
      yield* write(broken, `CREATE TABLE "c" ("id" integer);`);
      expect(yield* apply).toBe(1);

      yield* write("20260101000000_app", `CREATE TABLE "a" ("id" text);`);
      yield* write("20260102000000_app", `CREATE TABLE "d" ("id" integer);`);
      yield* remove(broken);
      expect(yield* Effect.flip(apply)).toMatchObject({
        _tag: "LedgerMismatchError",
        problems: [
          "20260104000000_app was applied, but is not in the folder",
          "20260101000000_app was changed after it was applied",
          "20260102000000_app is new, but sorts before an applied migration",
        ],
      });
      expect(
        yield* sql`SELECT name, created_at FROM "__alchemy_migrations" ORDER BY id LIMIT 1`,
      ).toEqual([{ name: "20260101000000_app", created_at: Date.UTC(2026, 0, 1) }]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(PgliteClient.layer(), NodeServices.layer))),
  );

  it.live("runs every migration in a folder, in order, and names a failing one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const out = yield* fs.makeTempDirectoryScoped();
      const broken = yield* fs.makeTempDirectoryScoped();
      const write = (dir: string, sql: string, into = out) =>
        fs
          .makeDirectory(path.join(into, dir), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(into, dir, "migration.sql"), sql)));
      yield* write(
        "20260101000000_app",
        `CREATE TABLE "a" ("id" integer);\n--> statement-breakpoint\nINSERT INTO "a" VALUES (1);`,
      );
      yield* write("20260102000000_app", `ALTER TABLE "a" ADD COLUMN "b" text;`);
      expect(yield* MigrationFiles.applyFolder(out)).toBe(2);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT * FROM "a"`).toEqual([{ id: 1, b: null }]);

      yield* write("20260101000000_app", `CREATE TABLE "c" ("id" integer);`, broken);
      yield* write("20260102000000_app", `ALTER TABLE "missing" ADD COLUMN "c" text;`, broken);
      const failed = yield* Effect.flip(MigrationFiles.applyFolder(broken));
      expect(failed).toMatchObject({ _tag: "ApplyFolderError", migration: "20260102000000_app" });
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(PgliteClient.layer(), NodeServices.layer))),
  );
});
