import { plain } from "./plain.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Client, comment, Constraint, Database, Index } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Table } from "../src/index.ts";
import { layer } from "../src/Client.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(layer({ filename: ":memory:" })));

const tags = (options: { strict?: boolean; withoutRowid?: boolean }) => {
  const table = Table.make(
    "tags",
    {
      name: Column.text(),
      kind: Column.text(),
      uses: Column.integer().default(0),
      featured: Column.boolean().default(false),
      weight: Column.numeric().nullable(),
    },
    (tb) => [Constraint.primaryKey({ columns: [tb.name, tb.kind] })],
  );
  return Table.withoutRowid(
    Table.strict(table, options.strict ?? false),
    options.withoutRowid ?? false,
  );
};

describe("SQLite table options", () => {
  it.effect("STRICT and WITHOUT ROWID tables, created and rebuilt", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const v1 = tags({ strict: true, withoutRowid: true });
        const plan = yield* Migrator.apply(Database.make("x", { tags: v1 }));
        expect(plan.statements[0]).toMatch(/\) WITHOUT ROWID, STRICT$/);
        // A decimal has numeric affinity: ANY in a strict table.
        expect(plan.statements[0]).toContain(`"weight" ANY`);
        const db = yield* Client.make(Database.make("x", { tags: v1 }));
        yield* db.insert(v1).values({ name: "sql", kind: "topic", featured: true, weight: "1.5" });
        expect(
          plain(yield* db.select({ featured: v1.featured, weight: v1.weight }).from(v1)),
        ).toEqual([{ featured: true, weight: "1.5" }]);
        // A strict table refuses text in an integer column.
        const err = yield* sql
          .unsafe(`INSERT INTO tags (name, kind, uses) VALUES ('a', 'b', 'many')`)
          .pipe(Effect.flip);
        expect(String(err.cause)).toMatch(/ConstraintError/);
        const info = () =>
          sql.unsafe<{ strict: number; wr: number }>(
            `SELECT strict, wr FROM pragma_table_list WHERE name = 'tags'`,
          );
        expect(yield* info()).toEqual([{ strict: 1, wr: 1 }]);

        const v2 = tags({});
        const plan2 = yield* Migrator.apply(Database.make("x", { tags: v2 }));
        expect(plan2.statements).toContain(`ALTER TABLE "__new_tags" RENAME TO "tags"`);
        expect(yield* info()).toEqual([{ strict: 0, wr: 0 }]);
        expect(yield* db.select({ name: v2.name }).from(v2)).toEqual([{ name: "sql" }]);
        expect((yield* Migrator.apply(Database.make("x", { tags: v2 }))).changes).toEqual([]);
      }),
    ),
  );

  it.effect("refuses Postgres table options", () =>
    run(
      Effect.gen(function* () {
        // As Postgres's Table.unlogged stores it.
        const t0 = Table.make("t", { a: Column.integer() });
        const target = {
          ...t0,
          [Table.TableTypeId]: { ...Table.meta(t0), options: { unlogged: true } },
        };
        const error = yield* Migrator.apply(Database.make("x", { t: target })).pipe(Effect.flip);
        expect(error._tag).toBe("UnsupportedChangeError");
        expect(error.message).toContain("unlogged");
      }),
    ),
  );
});

const notes = (text: string) =>
  comment(Table.make("notes", { body: Column.text().comment(text) }), text);

describe("SQLite comments", () => {
  it.effect("are left out, and changing one changes nothing", () =>
    run(
      Effect.gen(function* () {
        const plan = yield* Migrator.apply(Database.make("x", { notes: notes("a") }));
        expect(plan.statements.join("\n")).not.toContain("COMMENT");
        const plan2 = yield* Migrator.apply(Database.make("x", { notes: notes("b") }));
        expect(plan2.statements).toEqual([]);
      }),
    ),
  );
});

describe("SQLite index keys", () => {
  it.effect("take a collation", () =>
    run(
      Effect.gen(function* () {
        const users = Table.make("users", { email: Column.text() });
        const byEmail = Index.make("users_email_idx", users, [
          Index.key(users.email).collate("NOCASE"),
        ]);
        const plan = yield* Migrator.apply(Database.make("x", { users, byEmail }));
        expect(plan.statements).toContain(
          `CREATE INDEX "users_email_idx" ON "users" ("email" COLLATE "NOCASE")`,
        );
      }),
    ),
  );
});
