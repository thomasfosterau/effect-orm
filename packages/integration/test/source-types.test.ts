/**
 * Type-level tests for `Query.values`, `Postgres.generateSeries`,
 * `Postgres.unnest`, `Postgres.rowsFrom` and `Postgres.tableSample`, checked by `vp check` (the runtime body is empty).
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import { type Client, Column, Database, eq, Query, Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const posts = Pg.Table.make("posts", { id: Pg.Column.integer(), title: Pg.Column.text() });
const plain = Table.make("plain", { id: Column.integer() });
const notes = Sqlite.Table.make("notes", { id: Sqlite.Column.integer() });
const app = Database.make("app", posts, plain);
const lite = Database.make("lite", notes);
declare const db: Client.Client<typeof app>;
declare const ldb: Client.Client<typeof lite>;

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;
type Rows<Q> = Q extends { asEffect(): Effect.Effect<infer A, any, any> } ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("source types", () => {
  it("compiles", () => {});
});

export const sourceTypeTests = () => {
  check("Query.values: rows typed by the column builders", () => {
    const derived = Query.values("v", { id: Column.integer(), note: Column.text().nullable() }, [
      { id: 1, note: Option.none() },
    ]);
    expectTypeOf(derived.id).toExtend<Expr<number, "v">>();
    expectTypeOf(derived.note).toExtend<Expr<Option.Option<string>, "v">>();
    const selectQuery = db.select().from(derived);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly note: Option.Option<string> }>
    >();
    // @ts-expect-error id is a number
    Query.values("w", { id: Column.integer() }, [{ id: "1" }]);
    // @ts-expect-error note is missing
    Query.values("w", { id: Column.integer(), note: Column.text() }, [{ id: 1 }]);
    // Portable columns: usable on either dialect.
    const lq = ldb
      .select()
      .from(notes)
      .innerJoin(Query.values("w", { id: Column.integer() }, [{ id: 1 }]), eq(notes.id, notes.id));
    expectTypeOf<Run<typeof lq>>().toEqualTypeOf<never>();
  });

  check("generateSeries and unnest are Postgres sources", () => {
    const derived = Pg.Postgres.generateSeries("n", 1, 3);
    const selectQuery = db.select({ n: derived.value }).from(derived);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<ReadonlyArray<{ readonly n: number }>>();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    const unnestResult = Pg.Postgres.unnest(
      "u",
      { id: Pg.Column.integer(), title: Pg.Column.text() },
      { id: [1], title: ["a"] },
      { ordinality: "i" },
    );
    const uq = db.select().from(unnestResult);
    expectTypeOf<Rows<typeof uq>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly title: string; readonly i: number }>
    >();
    // @ts-expect-error title is an array of text
    Pg.Postgres.unnest("u", { title: Pg.Column.text() }, { title: [1] });
    // @ts-expect-error an array for every column
    Pg.Postgres.unnest("u", { id: Pg.Column.integer(), title: Pg.Column.text() }, { id: [1] });
    // Like the SQLite extensions' sources, a Postgres source is not refused
    // on SQLite by its type: compiling it there throws.
    void ldb
      .select()
      .from(notes)
      .crossJoin(Pg.Postgres.generateSeries("n", 1, 3));
  });

  check("Postgres.rowsFrom: every column nullable, plus ordinality", () => {
    const derived = Pg.Postgres.rowsFrom(
      "z",
      [
        Pg.Postgres.generateSeries("s", 1, 3),
        Pg.Postgres.unnest("u", { title: Pg.Column.text() }, { title: ["a"] }),
      ],
      { ordinality: "n" },
    );
    const selectQuery = db.select().from(derived);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly value: Option.Option<number>;
        readonly title: Option.Option<string>;
        readonly n: number;
      }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    // @ts-expect-error at least one source
    Pg.Postgres.rowsFrom("z", []);
  });

  check("Postgres.tableSample: a Postgres table, typed like the table", () => {
    const some = Pg.Postgres.tableSample(posts, "bernoulli", 10, { repeatable: 1 });
    const selectQuery = db.select({ title: some.title }).from(some).where(eq(some.id, 1));
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly title: string }>
    >();
    // @ts-expect-error not a sampling method
    Pg.Postgres.tableSample(posts, "random", 10);
    // @ts-expect-error TABLESAMPLE is Postgres only
    Pg.Postgres.tableSample(notes, "system", 10);
    // @ts-expect-error not on a portable table either
    Pg.Postgres.tableSample(plain, "system", 10);
  });
};
