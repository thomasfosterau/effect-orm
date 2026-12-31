import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, Constraint, Database, eq, gte, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA foreign_keys = ON");
    return yield* effect;
  }).pipe(Effect.provide(layer({ filename: ":memory:" })));

const failed = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((value) => value._tag),
  );

const versionColumns = () => ({
  id: Column.integer(),
  version: Column.integer(),
  words: Column.integer().default(0),
});

const versions = Table.make("versions", versionColumns(), (table) => [
  Constraint.primaryKey({ columns: [table.id, table.version] }),
  Constraint.check("versions_words_check", gte(table.words, 0)),
]);

const links = Table.make(
  "links",
  {
    versionId: Column.integer().named("version_id"),
    version: Column.integer(),
    url: Column.text(),
  },
  (table) => [
    Constraint.unique().on(table.versionId, table.version, table.url),
    Constraint.foreignKey({
      columns: [table.versionId, table.version],
      foreignColumns: [versions.id, versions.version],
      onDelete: "cascade",
    }),
  ],
);

const app = Database.make("app", { links, versions });

describe("SQLite constraints", () => {
  it.effect("creates and enforces table-level constraints", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(app);
        expect(plan.statements).toEqual([
          `CREATE TABLE "versions" (
  "id" INTEGER NOT NULL,
  "version" INTEGER NOT NULL,
  "words" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "versions_pkey" PRIMARY KEY ("id", "version"),
  CONSTRAINT "versions_words_check" CHECK ("words" >= 0)
)`,
          `CREATE TABLE "links" (
  "version_id" INTEGER NOT NULL,
  "version" INTEGER NOT NULL,
  "url" TEXT NOT NULL,
  CONSTRAINT "links_version_id_version_url_key" UNIQUE ("version_id", "version", "url"),
  CONSTRAINT "links_version_id_version_fkey" FOREIGN KEY ("version_id", "version") REFERENCES "versions"("id", "version") ON DELETE CASCADE
)`,
        ]);
        const db = yield* Client.make(app);
        yield* db.insert(versions).values({ id: 1, version: 1 });
        yield* db.insert(links).values({ versionId: 1, version: 1, url: "a" });
        expect(yield* failed(db.insert(versions).values({ id: 1, version: 1 }))).toBe(
          "UniqueViolation",
        );
        expect(yield* failed(db.insert(versions).values({ id: 2, version: 1, words: -1 }))).toBe(
          "CheckViolation",
        );
        expect(yield* failed(db.insert(links).values({ versionId: 1, version: 1, url: "a" }))).toBe(
          "UniqueViolation",
        );
        expect(yield* failed(db.insert(links).values({ versionId: 1, version: 2, url: "b" }))).toBe(
          "ForeignKeyViolation",
        );
        yield* db.deleteFrom(versions).where(eq(versions.id, 1));
        expect(yield* db.select().from(links)).toEqual([]);
      }),
    ),
  );

  it.effect("rebuilds the table when a constraint changes, keeping its rows", () =>
    run(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(versions).values({ id: 1, version: 1, words: 3 });
        const versions2 = Table.make("versions", versionColumns(), (table) => [
          Constraint.primaryKey({ columns: [table.id, table.version] }),
          Constraint.check("versions_words_check", gte(table.words, 1)),
        ]);
        const v2 = Database.make("app", { links, versions: versions2 });
        const plan = yield* Migrator.apply(v2);
        expect(plan.statements).toContain(`ALTER TABLE "__new_versions" RENAME TO "versions"`);
        const db2 = yield* Client.make(v2);
        expect(yield* db2.select({ words: versions2.words }).from(versions2)).toEqual([
          { words: 3 },
        ]);
        expect(yield* failed(db2.insert(versions2).values({ id: 2, version: 1 }))).toBe(
          "CheckViolation",
        );
        expect((yield* Migrator.apply(v2)).changes).toEqual([]);
      }),
    ),
  );

  it.effect("ON CONFLICT REPLACE on a unique constraint, and deferred foreign keys", () =>
    run(
      Effect.gen(function* () {
        const owners = Table.make("owners", { id: Column.integer().primaryKey() });
        const pets = Table.make(
          "pets",
          {
            id: Column.integer().primaryKey(),
            name: Column.text(),
            ownerId: Column.integer().named("owner_id"),
          },
          (table) => [
            Constraint.unique("pets_name_key").on(table.name).onConflict("replace"),
            Constraint.foreignKey({
              columns: [table.ownerId],
              foreignColumns: [owners.id],
            }).deferrable({
              initiallyDeferred: true,
            }),
          ],
        );
        const petsDb = Database.make("pets", { owners, pets });
        const plan = yield* Migrator.apply(petsDb);
        expect(plan.statements.join("\n")).toContain(
          `CONSTRAINT "pets_name_key" UNIQUE ("name") ON CONFLICT REPLACE`,
        );
        expect(plan.statements.join("\n")).toContain("DEFERRABLE INITIALLY DEFERRED");
        const db = yield* Client.make(petsDb);
        // The pet before its owner: checked at commit.
        yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(pets).values({ id: 1, name: "Rex", ownerId: 7 });
            yield* db.insert(owners).values({ id: 7 });
          }),
        );
        // A second Rex replaces the first.
        yield* db.insert(pets).values({ id: 2, name: "Rex", ownerId: 7 });
        expect(yield* db.select({ id: pets.id }).from(pets)).toEqual([{ id: 2 }]);
      }),
    ),
  );

  it.effect("refuses NULLS NOT DISTINCT", () =>
    run(
      Effect.gen(function* () {
        const table = Table.make("t", { a: Column.integer().nullable() }, (tb) => [
          Constraint.unique().on(tb.a).nullsNotDistinct(),
        ]);
        const error = yield* Migrator.apply(Database.make("x", { t: table })).pipe(Effect.flip);
        expect(error._tag).toBe("UnsupportedChangeError");
      }),
    ),
  );

  it.effect("refuses tables in a namespace (a Postgres schema)", () =>
    run(
      Effect.gen(function* () {
        const table = Table.makeIn("core")("t", { a: Column.integer() });
        const error = yield* Migrator.apply(Database.make("x", { t: table })).pipe(Effect.flip);
        expect(error._tag).toBe("UnsupportedChangeError");
        expect(error.message).toContain("schema");
      }),
    ),
  );

  it.effect("refuses array columns", () =>
    run(
      Effect.gen(function* () {
        const table = Table.make("t", { a: Column.text().array() });
        const error = yield* Migrator.apply(Database.make("x", { t: table })).pipe(Effect.flip);
        expect(error._tag).toBe("UnsupportedChangeError");
        expect(error.message).toContain("array");
      }),
    ),
  );
});
