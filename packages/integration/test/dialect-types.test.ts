/**
 * Type-level tests for dialect-only syntax, checked by `vp check` (the
 * runtime body is empty): Postgres-only expressions and clauses fail to type
 * check in a query over SQLite tables, and the other way round.
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import type * as BigDecimal from "effect/BigDecimal";
import type * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  arrayContains,
  type Client,
  Column,
  Constraint,
  Database,
  eq,
  Index,
  sql,
  Table,
  unionAll,
} from "@thomasfosterau/effect-orm";
import { custom } from "@thomasfosterau/effect-orm/Column";
import type { PostgresOnly, SqliteOnly } from "@thomasfosterau/effect-orm/Dialect";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const pgDocs = Table.make("pg_docs", {
  id: Pg.Column.integer().autoIncrement(),
  title: Pg.Column.text(),
  tags: Pg.Column.text().array(),
  search: Pg.Column.tsvector(),
  meta: Pg.Column.jsonb(Schema.Struct({ a: Schema.Finite })),
});
const liteDocs = Table.make("lite_docs", {
  id: Sqlite.Column.integer().autoIncrement(),
  title: Sqlite.Column.text(),
  meta: Sqlite.Column.json(Schema.Struct({ a: Schema.Finite })),
});
const plainDocs = Table.make("plain_docs", {
  id: custom("integer", Schema.Int),
  title: custom("text", Schema.String),
});
const pgApp = Database.make("pg", { pgDocs, plainDocs });
const liteApp = Database.make("lite", { liteDocs });
declare const pg: Client.Client<typeof pgApp>;
declare const lite: Client.Client<typeof liteApp>;

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("dialect types", () => {
  it("compiles", () => {});
});

export const dialectTypeTests = () => {
  check("tables know their dialect from their columns", () => {
    expectTypeOf<Table.Dialects<typeof pgDocs>>().toEqualTypeOf<"postgres">();
    expectTypeOf<Table.Dialects<typeof liteDocs>>().toEqualTypeOf<"sqlite">();
    expectTypeOf<Table.Dialects<typeof plainDocs>>().toEqualTypeOf<never>();
    expectTypeOf<Table.Scope<typeof pgDocs>>().toEqualTypeOf<"pg_docs" | PostgresOnly>();
    expectTypeOf<Table.Scope<typeof liteDocs>>().toEqualTypeOf<"lite_docs" | SqliteOnly>();
    expectTypeOf<Table.Scope<typeof plainDocs>>().toEqualTypeOf<"plain_docs">();
    const stamped = Pg.Table.of(plainDocs);
    expectTypeOf<Table.Dialects<typeof stamped>>().toEqualTypeOf<"postgres">();
    const made = Pg.Table.make("made", { id: Pg.Column.integer(), at: Pg.Column.date() });
    expectTypeOf<Table.Scope<typeof made>>().toEqualTypeOf<"made" | PostgresOnly>();
  });

  check("Postgres-only expressions", () => {
    const expr = Pg.Search.plaintoTsquery("cats");
    pg.select().from(pgDocs).where(Pg.Search.matches(pgDocs.search, expr));
    pg.select()
      .from(pgDocs)
      .where(arrayContains(pgDocs.tags, ["a"]));
    // A portable table accepts standard SQL alone, until it joins a Postgres table.
    const portable = pg.select({ n: Pg.Search.similarity(plainDocs.title, "x") }).from(plainDocs);
    expectTypeOf<Run<typeof portable>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    const joined = pg
      .select({ n: Pg.Search.similarity(plainDocs.title, "x") })
      .from(plainDocs)
      .innerJoin(pgDocs, eq(pgDocs.id, plainDocs.id));
    expectTypeOf<Run<typeof joined>>().toEqualTypeOf<never>();
    // @ts-expect-error trigram similarity is Postgres only
    lite.select().from(liteDocs).where(Pg.Search.similar(liteDocs.title, "x"));
    lite
      .select()
      .from(liteDocs)
      // @ts-expect-error a tsquery is Postgres only
      .where(eq(liteDocs.title, Pg.Search.toTsvector("english", liteDocs.title)));
    // A Postgres-only selection: the query can't run on SQLite.
    const sel = lite.select({ n: Pg.Search.similarity(liteDocs.title, "x") }).from(liteDocs);
    expectTypeOf<Run<typeof sel>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    // @ts-expect-error not in an update either
    lite.update(liteDocs).set({ title: Pg.Search.toTsvector("english", "x") });
  });

  check("SQLite-only expressions", () => {
    lite.select({ m: Sqlite.Json.patch(liteDocs.meta, { a: 1 }) }).from(liteDocs);
    const selectQuery = pg.select({ ok: Sqlite.Json.valid(pgDocs.meta) }).from(pgDocs);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<TableNotInQuery<SqliteOnly>>();
    // SQLite extension functions, and their virtual tables, are SQLite's.
    lite.select({ n: Sqlite.MathFunctions.sqrt(liteDocs.id) }).from(liteDocs);
    // @ts-expect-error regexp (sqlean) is SQLite only
    pg.select().from(pgDocs).where(Sqlite.Sqlean.regexp.like(pgDocs.title, "^a"));
    const words = Sqlite.Fts5.table("words", { body: Sqlite.Column.text() });
    expectTypeOf<Table.Dialects<typeof words>>().toEqualTypeOf<"sqlite">();
  });

  check("dialect-only functions", () => {
    pg.select({ t: Pg.Postgres.initcap(pgDocs.title) }).from(pgDocs);
    lite.select({ t: Sqlite.Sqlite.hex(liteDocs.title) }).from(liteDocs);
    expectTypeOf(Pg.Postgres.lpad(pgDocs.title, 3)).toEqualTypeOf<
      Expr<string, "pg_docs" | PostgresOnly>
    >();
    // @ts-expect-error ILIKE is Postgres only
    lite.select().from(liteDocs).where(Pg.Postgres.ilike(liteDocs.title, "a%"));
    // @ts-expect-error GLOB is SQLite only
    pg.select().from(pgDocs).where(Sqlite.Sqlite.glob(pgDocs.title, "a*"));
    const portable = pg.select({ t: Pg.Postgres.reverse(plainDocs.title) }).from(plainDocs);
    expectTypeOf<Run<typeof portable>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
  });

  check("Postgres-only clauses", () => {
    const sub = lite.select({ id: liteDocs.id }).from(liteDocs).as("sub");
    // @ts-expect-error LATERAL joins are Postgres only
    lite.select().from(liteDocs).crossJoinLateral(sub);

    const locked = lite.select().from(liteDocs).for("update");
    expectTypeOf<Run<typeof locked>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    expectTypeOf<Run<ReturnType<typeof pg.select>>>().toEqualTypeOf<never>();
    const pgLocked = pg.select().from(pgDocs).for("update");
    expectTypeOf<Run<typeof pgLocked>>().toEqualTypeOf<never>();

    const distinctOn = lite.selectDistinctOn([liteDocs.title]).from(liteDocs);
    expectTypeOf<Run<typeof distinctOn>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    const pgDistinctOn = pg.selectDistinctOn([pgDocs.title]).from(pgDocs);
    expectTypeOf<Run<typeof pgDistinctOn>>().toEqualTypeOf<never>();

    const firstSelectQuery = lite.select({ id: liteDocs.id }).from(liteDocs);
    expectTypeOf<
      Run<ReturnType<typeof firstSelectQuery.intersectAll<typeof firstSelectQuery>>>
    >().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    expectTypeOf<
      Run<ReturnType<typeof firstSelectQuery.unionAll<typeof firstSelectQuery>>>
    >().toEqualTypeOf<never>();
    const secondSelectQuery = pg.select({ id: pgDocs.id }).from(pgDocs);
    expectTypeOf<
      Run<ReturnType<typeof secondSelectQuery.exceptAll<typeof secondSelectQuery>>>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      Run<ReturnType<typeof unionAll<typeof secondSelectQuery, [typeof secondSelectQuery]>>>
    >().toEqualTypeOf<never>();
  });

  check("indexes and constraints of a table accept its dialect's syntax", () => {
    Index.make("pg_docs_title", pgDocs, [Pg.Search.toTsvector("english", pgDocs.title)]);
    // @ts-expect-error a Postgres-only expression on a SQLite table
    Index.make("lite_docs_title", liteDocs, [Pg.Search.toTsvector("english", liteDocs.title)]);
  });

  check("Postgres arrays: element types, and Postgres only", () => {
    const { Postgres } = Pg;
    const selectQuery = pg
      .select({
        first: Postgres.at(pgDocs.tags, 1),
        n: Postgres.cardinality(pgDocs.tags),
        built: Postgres.array(pgDocs.title, pgDocs.title),
      })
      .from(pgDocs);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    pg.select()
      .from(pgDocs)
      .where(eq(Postgres.arrayPosition(pgDocs.tags, "a"), 1));
    // @ts-expect-error the element is text, not a number
    Postgres.arrayPosition(pgDocs.tags, 1);
    // @ts-expect-error not an array
    Postgres.at(pgDocs.title, 1);
    // @ts-expect-error appending a number to text[]
    Postgres.arrayAppend(pgDocs.tags, 1);
    // @ts-expect-error concatenating arrays of other types
    Postgres.arrayCat(pgDocs.tags, Postgres.array(pgDocs.id));
    const arr = Postgres.array(liteDocs.title);
    const one = eq(Postgres.cardinality(arr), 1);
    // @ts-expect-error arrays are Postgres only
    lite.select().from(liteDocs).where(one);
  });

  check("Postgres ranges: typed by the element", () => {
    const { Postgres, Range } = Pg;
    const spans = Table.make("spans", {
      seats: Pg.Column.int4range(),
      during: Pg.Column.tstzrange().nullable(),
      slots: Pg.Column.int4multirange(),
    });
    expectTypeOf(Postgres.rangeLower(spans.seats)).toEqualTypeOf<
      Expr<Option.Option<number>, "spans" | PostgresOnly>
    >();
    expectTypeOf(Postgres.rangeContains(spans.seats, 3)).toEqualTypeOf<
      Expr<boolean, "spans" | PostgresOnly>
    >();
    expectTypeOf(Postgres.rangeIsEmpty(spans.during)).toEqualTypeOf<
      Expr<Option.Option<boolean>, "spans" | PostgresOnly>
    >();
    Postgres.rangeOverlaps(spans.seats, Range.make(1, 2));
    Postgres.rangeContains(spans.slots, Range.make(1, 2));
    Postgres.rangeOverlaps(spans.seats, spans.slots);
    // @ts-expect-error the element is a number, not text
    Postgres.rangeContains(spans.seats, "3");
    // @ts-expect-error a range of instants, not numbers
    Postgres.rangeOverlaps(spans.seats, spans.during);
    // @ts-expect-error not a range
    Postgres.rangeLower(pgDocs.title);
    // @ts-expect-error a daterange's bounds are dates (text), not numbers
    Postgres.range("daterange", 1, 2);
    // @ts-expect-error not a bounds spec
    Range.make(1, 2, "[[");
  });

  check("More Postgres column types decode to typed values", () => {
    const kinds = Table.make("kinds", {
      span: Pg.Column.interval(),
      wait: Pg.Column.interval({ mode: "duration" }),
      cost: Pg.Column.money(),
      spot: Pg.Column.point(),
      ring: Pg.Column.circle().nullable(),
      host: Pg.Column.inet(),
    });
    type Row = Table.Select<typeof kinds>;
    expectTypeOf<Row["span"]>().toEqualTypeOf<Pg.Interval.Interval>();
    expectTypeOf<Row["wait"]>().toEqualTypeOf<Duration.Duration>();
    expectTypeOf<Row["cost"]>().toEqualTypeOf<BigDecimal.BigDecimal>();
    expectTypeOf<Row["spot"]>().toEqualTypeOf<Pg.Geometric.Point>();
    expectTypeOf<Row["ring"]>().toEqualTypeOf<Option.Option<Pg.Geometric.Circle>>();
    expectTypeOf<Row["host"]>().toEqualTypeOf<string>();
    expectTypeOf<Table.Dialects<typeof kinds>>().toEqualTypeOf<"postgres">();
  });

  check("Identity columns and sequences are Postgres only", () => {
    const seq = Pg.Sequence.make("n");
    const ids = Table.make("ids", {
      always: custom("integer", Schema.Int).identity({ always: true }),
      byDefault: custom("integer", Schema.Int).identity({ start: 10 }),
      next: custom("bigint", Schema.BigInt).defaultSql(Pg.Sequence.nextvalDefault(seq)),
      name: custom("text", Schema.String),
    });
    expectTypeOf<Table.Dialects<typeof ids>>().toEqualTypeOf<"postgres">();
    // GENERATED ALWAYS is never written; BY DEFAULT and the sequence default are optional.
    expectTypeOf<keyof Table.Insert<typeof ids>>().toEqualTypeOf<"byDefault" | "next" | "name">();
    expectTypeOf<{ name: string }>().toExtend<Table.Insert<typeof ids>>();
    expectTypeOf<NonNullable<Table.Insert<typeof ids>["byDefault"]>>().toEqualTypeOf<number>();
    const selectQuery = lite.select({ n: Pg.Postgres.nextval(seq) }).from(liteDocs);
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    // An identity marks a SQLite column Postgres too.
    const mixed = Table.make("t", { id: Sqlite.Column.integer().identity() });
    expectTypeOf<Table.Dialects<typeof mixed>>().toEqualTypeOf<"sqlite" | "postgres">();
  });

  check("Policy conditions are over the policy's own table", () => {
    const owned = Pg.Table.rowLevelSecurity(
      Table.make("owned", { id: Pg.Column.integer(), owner: Pg.Column.text() }),
    );
    Pg.Policy.make("mine", owned, {
      using: (table) => eq(table.owner, Pg.Postgres.currentUser()),
      withCheck: eq(owned.owner, Pg.Postgres.currentSetting("app.user")),
    });
    // @ts-expect-error another table's column
    Pg.Policy.make("theirs", owned, { using: () => eq(pgDocs.title, "x") });
    // @ts-expect-error not a boolean condition
    Pg.Policy.make("count", owned, { using: (table) => table.id });
    // @ts-expect-error not a command
    Pg.Policy.make("odd", owned, { for: "truncate" });
  });

  check("Constraint options follow the table's dialect", () => {
    Table.make("pg_slots", { a: Pg.Column.integer(), r: Pg.Column.int4range() }, (table) => [
      Constraint.exclude().on([table.r, "&&"]),
      Constraint.unique().on(table.a).deferrable(),
      Constraint.check("pg_slots_a", eq(table.a, 1)).notValid(),
    ]);
    Table.make("lite_pets", { a: Sqlite.Column.integer(), b: Sqlite.Column.integer() }, (table) => [
      Constraint.unique().on(table.a).onConflict("replace"),
      Constraint.foreignKey({ columns: [table.b], foreignColumns: [liteDocs.id] }).deferrable(),
    ]);
    // @ts-expect-error exclusion constraints are Postgres only
    Table.make("lite_x", { r: Sqlite.Column.integer() }, (table) => [
      Constraint.exclude().on([table.r, "="]),
    ]);
    // @ts-expect-error ON CONFLICT on a constraint is SQLite only
    Table.make("pg_x", { a: Pg.Column.integer() }, (table) => [
      Constraint.unique().on(table.a).onConflict("ignore"),
    ]);
  });

  check("Set-returning functions are typed sources", () => {
    const titled = Pg.Function.table(
      "titled",
      {
        args: { min: Pg.Column.integer() },
        returns: { id: Pg.Column.integer(), title: Pg.Column.text().nullable() },
      },
      () => Pg.Function.sql(sql`SELECT 1, NULL`),
    );
    const derived = titled("t", { min: 1 });
    const selectQuery = pg.select({ id: derived.id, title: derived.title }).from(derived);
    expectTypeOf<Effect.Success<ReturnType<typeof selectQuery.asEffect>>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly title: Option.Option<string> }>
    >();
    // @ts-expect-error a wrong argument type
    titled("t", { min: "one" });
    const archive = Pg.Function.procedure("archive", { args: { days: Pg.Column.integer() } }, () =>
      Pg.Function.sql(sql`SELECT 1`),
    );
    Pg.Function.call(archive, { days: 1 });
    // @ts-expect-error a missing argument
    Pg.Function.call(archive);
    const fn = Pg.Function.make("f", { returns: "boolean", body: "" });
    const op = Pg.Operator.make("~~~", {
      left: Pg.Column.integer(),
      right: Pg.Column.integer(),
      returns: Pg.Column.boolean(),
      function: fn,
    });
    expectTypeOf(op(pgDocs.id, 1)).toEqualTypeOf<Expr<boolean, "pg_docs" | PostgresOnly>>();
    // @ts-expect-error an operand of the wrong type
    op(pgDocs.title, 1);
    const agg = Pg.Aggregate.make("agg", {
      args: { v: Pg.Column.integer() },
      state: Pg.Column.bigint(),
      step: fn,
    });
    type ValueOf<E> = E extends Expr<infer T, any> ? T : never;
    expectTypeOf<ValueOf<ReturnType<typeof agg<{ v: typeof pgDocs.id }>>>>().toEqualTypeOf<
      Option.Option<bigint>
    >();
  });

  check("Table options make the table their dialect's", () => {
    const plain = Table.make("plain", { id: Column.integer() });
    const cache = Pg.Table.storage(Pg.Table.unlogged(plain), { fillfactor: 70 });
    expectTypeOf<Table.Dialects<typeof cache>>().toEqualTypeOf<"postgres">();
    const strict = Sqlite.Table.withoutRowid(Sqlite.Table.strict(plain));
    expectTypeOf<Table.Dialects<typeof strict>>().toEqualTypeOf<"sqlite">();
    Pg.Table.inherits(Pg.Table.make("child", { id: Pg.Column.integer() }), [plain, cache]);
    // @ts-expect-error a SQLite table is not unlogged
    Pg.Table.unlogged(liteDocs);
    // @ts-expect-error nor inherits
    Pg.Table.inherits(plain, [strict]);
    // @ts-expect-error a Postgres table is not STRICT
    Sqlite.Table.strict(pgDocs);
    // @ts-expect-error not a storage parameter
    Pg.Table.storage(plain, { fillfactr: 70 });
  });
};
