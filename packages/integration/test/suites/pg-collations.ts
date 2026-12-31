/**
 * Postgres collations: declared collations, collated columns, `COLLATE` in
 * expressions, and the migrator changing a column's collation in place.
 */
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { asc, collate, Database, eq, Table } from "@thomasfosterau/effect-orm";
import { Collation, Column } from "@thomasfosterau/effect-orm-pg";
import { type Harness, rawQuery, setup, test, plain } from "../harness.ts";

export const postgresCollations = (h: Harness) => {
  // A copy of the byte-order "C" collation: every server has it.
  const bytes = Collation.copy("bytewise", "C");
  const words = Table.make("words", {
    id: Column.integer().primaryKey(),
    word: Column.text().collate(bytes),
    plain: Column.text().nullable(),
  });
  // Declared after the table: the column's dependency orders them.
  const app = Database.make("pgcollations", { words, bytes });
  const seed = [
    { id: 1, word: "banana", plain: "banana" },
    { id: 2, word: "Apple", plain: "Apple" },
    { id: 3, word: "apple", plain: "apple" },
  ];

  describe("postgres collations", () => {
    test(h, "a declared collation on a column, and COLLATE in expressions", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* db.insert(words).values(seed);
        // Byte order: uppercase first.
        const sorted = yield* db.select({ w: words.word }).from(words).orderBy(asc(words.word));
        expect(sorted.map((result) => result.w)).toEqual(["Apple", "apple", "banana"]);
        const byC = yield* db
          .select({ w: words.plain })
          .from(words)
          .orderBy(asc(collate(words.plain, "C")));
        expect(plain(byC.map((result) => result.w))).toEqual(["Apple", "apple", "banana"]);
        const same = yield* db
          .select({ id: words.id })
          .from(words)
          .where(eq(collate(words.plain, bytes), "apple"));
        expect(same).toEqual([{ id: 3 }]);
        const [col] = yield* rawQuery<{ collation: string }>(
          `SELECT c.collname AS collation FROM pg_attribute a JOIN pg_collation c ON c.oid = a.attcollation
           WHERE a.attrelid = 'words'::regclass AND a.attname = 'word'`,
        );
        expect(col?.collation).toBe("bytewise");
      }),
    );

    test(h, "the migrator changes a column's collation in place", () =>
      Effect.gen(function* () {
        yield* h.migrator.apply(app);
        const v2 = Database.make("pgcollations", {
          bytes,
          words: Table.make("words", {
            id: Column.integer().primaryKey(),
            word: Column.text(),
            plain: Column.text().collate("C").nullable(),
          }),
        });
        const plan = yield* h.migrator.apply(v2);
        expect(plan.statements).toEqual([
          `ALTER TABLE "words" ALTER COLUMN "word" TYPE text COLLATE "default"`,
          `ALTER TABLE "words" ALTER COLUMN "plain" TYPE text COLLATE "C"`,
        ]);
        expect((yield* h.migrator.apply(v2)).statements).toEqual([]);
        // The collation goes once nothing uses it.
        const v3 = Database.make("pgcollations", { words: v2.objects.words });
        const plan3 = yield* h.migrator.apply(v3, { allowDestructive: true });
        expect(plan3.statements).toEqual([`DROP COLLATION IF EXISTS "bytewise"`]);
      }),
    );
  });
};
