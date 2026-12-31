/**
 * Extensions whose libraries aren't available in tests: what they render.
 */
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { it } from "@effect/vitest";
import { describe, expect, expectTypeOf } from "vite-plus/test";
import { Client, Database, type Expr, Table } from "@thomasfosterau/effect-orm";
import type { SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import {
  Column,
  Extension,
  Extensions,
  Migrator,
  Spellfix1,
  Sqlean,
  SqliteVec,
} from "../src/index.ts";
import { layer } from "../src/Client.ts";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  email: Column.text().nullable(),
  score: Column.real(),
});

const vocabulary = Spellfix1.table("vocabulary");
const app = Database.make("app", Sqlean.extension, Spellfix1.extension, users, vocabulary);

/** A client whose queries are only rendered, over a throwaway in-memory database. */
const makeDb = Client.make(app).pipe(Effect.provide(layer({ filename: ":memory:" })));

describe("sqlean", () => {
  it.effect("renders typed calls", () =>
    Effect.gen(function* () {
      const db = yield* makeDb;
      const selectQuery = db
        .select({
          slug: Sqlean.Text.lower(users.name),
          part: Sqlean.Text.split(users.name, " ", 1),
          id: Sqlean.Uuid.uuid7(),
          domain: Sqlean.Regexp.capture(users.email, "@(.+)$", 1),
          hash: Sqlean.Crypto.encode(Sqlean.Crypto.hash("sha256", users.name), "hex"),
          dist: Sqlean.Fuzzy.leven(users.name, "Ada"),
        })
        .from(users)
        .where(Sqlean.Regexp.like(users.email, "@example\\.com$"));
      expect(selectQuery.toSQL().sql).toBe(
        `SELECT text_lower("users"."name") AS "c0", text_split("users"."name", ?, ?) AS "c1", uuid7() AS "c2", regexp_capture("users"."email", ?, ?) AS "c3", crypto_encode(crypto_sha256("users"."name"), ?) AS "c4", fuzzy_leven("users"."name", ?) AS "c5" FROM "users" WHERE regexp_like("users"."email", ?)`,
      );
      expectTypeOf(selectQuery).toExtend<
        Effect.Effect<
          ReadonlyArray<{
            slug: Option.Option<string>;
            part: Option.Option<string>;
            id: string;
            domain: Option.Option<string>;
            hash: Option.Option<string>;
            dist: Option.Option<number>;
          }>,
          any,
          any
        >
      >();
    }),
  );

  it.effect("renders aggregates and table-valued functions", () =>
    Effect.gen(function* () {
      const db = yield* makeDb;
      const table = Sqlean.Stats.seq(1, 3, 1, "s");
      expect(
        db
          .select({ m: Sqlean.Stats.median(users.score), p: Sqlean.Stats.perc(users.score, 90) })
          .from(users)
          .toSQL().sql,
      ).toBe(
        `SELECT stats_median("users"."score") AS "c0", stats_perc("users"."score", ?) AS "c1" FROM "users"`,
      );
      expect(db.select({ v: table.value }).from(table).toSQL().sql).toBe(
        `SELECT "s"."value" AS "c0" FROM stats_seq(?, ?, ?) AS "s"`,
      );
    }),
  );

  it("provides every module from the bundle", () => {
    const needsRegexp = Table.requires(users, Sqlean.regexp);
    Database.make("a", Sqlean.extension, needsRegexp);
    Database.make("b", Sqlean.regexp, needsRegexp);
    // @ts-expect-error neither the bundle nor the module is declared
    Database.make("c", needsRegexp);
    expect(Sqlean.extension.library()).toEqual(Option.some({ path: "sqlean" }));
    expect(Sqlean.uuid.library()).toEqual(Option.some({ path: "uuid" }));
    expect(Sqlean.extension.with("/opt/sqlean").library()).toEqual(
      Option.some({ path: "/opt/sqlean" }),
    );
  });
});

describe("spellfix1", () => {
  it.effect("renders the table and its queries", () =>
    Effect.gen(function* () {
      const db = yield* makeDb;
      const plan = yield* Migrator.plan(app);
      expect(plan.statements).toContain(`CREATE VIRTUAL TABLE "vocabulary" USING spellfix1()`);
      const selectQuery = db
        .select({ word: vocabulary.word, distance: vocabulary.distance })
        .from(vocabulary)
        .where(Spellfix1.match(vocabulary, "kernal", { top: 3 }));
      expect(selectQuery.toSQL().sql).toBe(
        `SELECT "vocabulary"."word" AS "c0", "vocabulary"."distance" AS "c1" FROM "vocabulary" WHERE ("vocabulary"."word" MATCH ? AND "vocabulary"."top" = ?)`,
      );
      expectTypeOf(Spellfix1.editdist3("a", users.name)).toEqualTypeOf<
        Expr.Expr<Option.Option<number>, "users" | SqliteOnly>
      >();
    }).pipe(Effect.provide(layer({ filename: ":memory:" }))),
  );
});

describe("Extensions", () => {
  it.effect("are typed values, with functions on the namespace", () =>
    Effect.gen(function* () {
      const db = yield* makeDb;
      const series = Extensions.Series.generate(1, 10, 2, "n");
      expect(
        db.select({ n: series.value, id: Extensions.Uuid.uuid() }).from(series).toSQL().sql,
      ).toBe(`SELECT "n"."value" AS "c0", uuid() AS "c1" FROM generate_series(?, ?, ?) AS "n"`);
      expect(
        db
          .select({ id: users.id })
          .from(users)
          .where(Extensions.Regexp.matches(users.name, "^A"))
          .toSQL().sql,
      ).toBe(`SELECT "users"."id" AS "c0" FROM "users" WHERE "users"."name" REGEXP ?`);
      expect(Extensions.sha3.library()).toEqual(Option.some({ path: "shathree" }));
      expect(Extensions.dbstat.loadable).toBe(false);
      expect(Option.getOrUndefined(SqliteVec.extension.library())?.path).toMatch(/vec0/);
      expect(Extension.isExtension(Extensions.uuid)).toBe(true);
    }),
  );
});
