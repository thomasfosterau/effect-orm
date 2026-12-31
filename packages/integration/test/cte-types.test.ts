/**
 * Type-level tests for common table expressions, checked by `vp check` (the
 * runtime body is empty): a CTE's columns, the rows of queries over it,
 * `Query.recursive`'s `self` and step, references to a CTE outside the
 * query, and dialects.
 */
import * as Option from "effect/Option";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expectTypeOf, it } from "vite-plus/test";
import {
  type Client,
  count,
  Database,
  eq,
  gt,
  Query,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import { custom } from "@thomasfosterau/effect-orm/Column";
import type { PostgresOnly } from "@thomasfosterau/effect-orm/Dialect";
import { type Expr, SqlInt } from "@thomasfosterau/effect-orm/Expr";
import type { TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const folders = Table.make("folders", {
  id: Pg.Column.integer().autoIncrement(),
  parentId: Pg.Column.integer().named("parent_id").nullable(),
  name: Pg.Column.text(),
  search: Pg.Column.tsvector(),
});
const files = Table.make("files", {
  id: Pg.Column.integer().autoIncrement(),
  folderId: Pg.Column.integer().named("folder_id"),
  size: Pg.Column.integer().nullable(),
});
const notes = Table.make("notes", {
  id: Sqlite.Column.integer().autoIncrement(),
  body: Sqlite.Column.text(),
});
const plain = Table.make("plain", {
  id: custom("integer", Schema.Int),
  title: custom("text", Schema.String),
});
const app = Database.make("app", folders, files, plain);
const lite = Database.make("lite", notes);
declare const db: Client.Client<typeof app>;
declare const ldb: Client.Client<typeof lite>;

type Requires<E> = E extends Effect.Effect<any, any, infer R> ? R : never;
type Run<Q> = Q extends { asEffect(): infer E } ? Requires<E> : never;
/** A column's or expression's value type, and its tables. */
type Col<E> = E extends Expr<infer T, infer L> ? { type: T; tables: L } : never;
type Rows<Q> = Q extends { asEffect(): Effect.Effect<infer A, any, any> } ? A : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("CTE types", () => {
  it("compiles", () => {});
});

export const cteTypeTests = () => {
  const big = db
    .select({ id: files.id, folderId: files.folderId, size: files.size })
    .from(files)
    .where(gt(files.size, 100))
    .as("big");

  check("a CTE's columns are typed, under its name", () => {
    expectTypeOf<Col<typeof big.id>>().toEqualTypeOf<{ type: number; tables: "big" }>();
    expectTypeOf<Col<typeof big.size>>().toEqualTypeOf<{
      type: Option.Option<number>;
      tables: "big";
    }>();
    // @ts-expect-error not a column of the CTE
    void big.name;
  });

  check("queries over a CTE: rows, joins, aggregates", () => {
    const selectQuery = db
      .with(big)
      .select({ name: folders.name, id: big.id, size: big.size })
      .from(big)
      .innerJoin(folders, eq(folders.id, big.folderId));
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly name: string;
        readonly id: number;
        readonly size: Option.Option<number>;
      }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();

    // A left-joined CTE's columns become nullable.
    const left = db
      .with(big)
      .select({ name: folders.name, id: big.id })
      .from(folders)
      .leftJoin(big, eq(big.folderId, folders.id));
    expectTypeOf<Rows<typeof left>>().toEqualTypeOf<
      ReadonlyArray<{ readonly name: string; readonly id: Option.Option<number> }>
    >();

    // Whole rows, nested by name once joined.
    const whole = db.with(big).select().from(big);
    expectTypeOf<Rows<typeof whole>>().toEqualTypeOf<
      ReadonlyArray<{
        readonly id: number;
        readonly folderId: number;
        readonly size: Option.Option<number>;
      }>
    >();

    // A CTE that reads an earlier one.
    const perFolder = db
      .select({ folderId: big.folderId, n: count() })
      .from(big)
      .groupBy(big.folderId)
      .as("per_folder");
    expectTypeOf<Col<typeof perFolder.n>>().toEqualTypeOf<{ type: number; tables: "per_folder" }>();
    const both = db.with(big, perFolder).select({ n: perFolder.n }).from(perFolder);
    expectTypeOf<Rows<typeof both>>().toEqualTypeOf<ReadonlyArray<{ readonly n: number }>>();
  });

  check("a CTE's columns are only usable where it is in FROM", () => {
    // In the selection: the query requires the CTE, and can't be run.
    const sel = db.with(big).select({ id: big.id }).from(folders);
    expectTypeOf<Run<typeof sel>>().toEqualTypeOf<TableNotInQuery<"big">>();
    // In WHERE: a type error where it is written.
    // @ts-expect-error big is not in this query
    db.with(big).select().from(folders).where(gt(big.size, 1));
    // Joined twice under one name.
    // @ts-expect-error Table "big" is already in this query
    db.with(big).select().from(big).innerJoin(big, eq(big.id, big.id));
  });

  check("db.with takes uncorrelated subqueries with distinct names", () => {
    // @ts-expect-error a table is not a CTE: db.with takes query.as(name)
    db.with(files);
    const correlated = db
      .select({ id: files.id })
      .from(files)
      .correlate(folders)
      .where(eq(files.folderId, folders.id))
      .as("correlated");
    // @ts-expect-error a correlated subquery can't be a CTE
    db.with(correlated);
    const again = db.select({ id: folders.id }).from(folders).as("big");
    // @ts-expect-error Two CTEs are named "big"
    db.with(big, again);
    // ...and as many distinct ones as you like.
    db.with(big, db.select({ id: folders.id }).from(folders).as("other"));
  });

  check("Query.recursive: self, step and result are typed by the base", () => {
    const tree = Query.recursive(
      "tree",
      db
        .select({ id: folders.id, depth: sql`0`.as(SqlInt) })
        .from(folders)
        .where(eq(folders.name, "root")),
      (self) => {
        expectTypeOf<Col<typeof self.id>>().toEqualTypeOf<{ type: number; tables: "tree" }>();
        expectTypeOf<Col<typeof self.depth>>().toEqualTypeOf<{ type: number; tables: "tree" }>();
        // @ts-expect-error not a column of the CTE
        void self.name;
        return db
          .select({ id: folders.id, depth: sql`${self.depth} + 1`.as(SqlInt) })
          .from(folders)
          .innerJoin(self, eq(folders.parentId, self.id));
      },
    );
    expectTypeOf<Col<typeof tree.depth>>().toEqualTypeOf<{ type: number; tables: "tree" }>();
    const selectQuery = db.select({ id: tree.id, depth: tree.depth }).from(tree);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number; readonly depth: number }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    // Also as a CTE declared up front, and in a subquery.
    db.with(tree).select({ n: count() }).from(tree);
    db.select().from(files).where(eq(files.folderId, files.id));
  });

  check("Query.recursive: the step must select the base's fields", () => {
    const base = db.select({ id: folders.id }).from(folders);
    // A field's type differs: parentId is nullable, the base's id is not.
    Query.recursive("t", base, (self) =>
      // @ts-expect-error Both queries must select the same fields: a field's type differs
      db.select({ id: folders.parentId }).from(folders).innerJoin(self, eq(folders.id, self.id)),
    );
    // A field is missing, or extra.
    Query.recursive("t", base, (self) =>
      // @ts-expect-error Both queries must select the same fields
      db
        .select({ id: folders.id, name: folders.name })
        .from(folders)
        .innerJoin(self, eq(folders.id, self.id)),
    );
    // The step reads only its own query's tables.
    Query.recursive("t", base, (self) =>
      db
        .select({ id: folders.id })
        .from(folders)
        // @ts-expect-error files is not in the step's query
        .innerJoin(self, eq(files.id, self.id)),
    );
  });

  check("CTEs keep their tables' dialect", () => {
    // A CTE over Postgres tables allows Postgres syntax in the query over it.
    const named = db.select({ id: folders.id, search: folders.search }).from(folders).as("named");
    const selectQuery = db
      .with(named)
      .select({ id: named.id })
      .from(named)
      .where(Pg.Search.matches(named.search, Pg.Search.plaintoTsquery("x")));
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    // ...and so does a recursive one.
    const tree = Query.recursive("tree", db.select({ id: folders.id }).from(folders), (self) =>
      db.select({ id: folders.id }).from(folders).innerJoin(self, eq(folders.parentId, self.id)),
    );
    const locked = db.select({ id: tree.id }).from(tree).for("update");
    expectTypeOf<Run<typeof locked>>().toEqualTypeOf<never>();
    // A CTE over portable tables accepts standard SQL only.
    const portable = db.select({ title: plain.title }).from(plain).as("portable");
    const pq = db
      .with(portable)
      .select({ t: Pg.Postgres.initcap(portable.title) })
      .from(portable);
    expectTypeOf<Run<typeof pq>>().toEqualTypeOf<TableNotInQuery<PostgresOnly>>();
    // A CTE over SQLite tables rejects Postgres syntax.
    const lnotes = ldb.select({ id: notes.id, body: notes.body }).from(notes).as("lnotes");
    // @ts-expect-error ILIKE is Postgres only
    ldb.with(lnotes).select().from(lnotes).where(Pg.Postgres.ilike(lnotes.body, "a%"));
  });

  check("AS [NOT] MATERIALIZED is an option of query.as", () => {
    const once = db.select({ id: files.id }).from(files).as("once", { materialized: true });
    expectTypeOf<Col<typeof once.id>>().toEqualTypeOf<{ type: number; tables: "once" }>();
    db.select({ id: files.id }).from(files).as("inlined", { materialized: false });
    // @ts-expect-error materialized is a boolean
    db.select({ id: files.id }).from(files).as("bad", { materialized: "yes" });
  });

  check("a data-modifying CTE is typed like its RETURNING rows (Postgres)", () => {
    const gone = db
      .deleteFrom(files)
      .where(gt(files.size, 100))
      .returning({ id: files.id, size: files.size })
      .as("gone");
    expectTypeOf<Col<typeof gone.id>>().toEqualTypeOf<{ type: number; tables: "gone" }>();
    expectTypeOf<Col<typeof gone.size>>().toEqualTypeOf<{
      type: Option.Option<number>;
      tables: "gone";
    }>();
    // @ts-expect-error not a returned column
    void gone.folderId;
    const selectQuery = db.select({ id: gone.id }).from(gone);
    expectTypeOf<Rows<typeof selectQuery>>().toEqualTypeOf<
      ReadonlyArray<{ readonly id: number }>
    >();
    expectTypeOf<Run<typeof selectQuery>>().toEqualTypeOf<never>();
    // Whole RETURNING rows, from an update.
    const renamed = db.update(folders).set({ name: "x" }).all().returning().as("renamed");
    expectTypeOf<Col<typeof renamed.parentId>>().toEqualTypeOf<{
      type: Option.Option<number>;
      tables: "renamed";
    }>();
    // SQLite has no data-modifying CTEs, and neither has a portable table.
    // @ts-expect-error Data-modifying CTEs are Postgres only
    ldb.deleteFrom(notes).all().returning({ id: notes.id }).as("lgone");
    // @ts-expect-error Data-modifying CTEs are Postgres only
    db.deleteFrom(plain).all().returning().as("pgone");
  });

  check("SEARCH and CYCLE add typed columns (Postgres)", () => {
    const base = db.select({ id: folders.id, parentId: folders.parentId }).from(folders);
    const tree = Query.recursive(
      "tree",
      base,
      (self) =>
        db
          .select({ id: folders.id, parentId: folders.parentId })
          .from(folders)
          .innerJoin(self, eq(folders.parentId, self.id)),
      {
        search: { first: "depth", by: ["id"], set: "seq" },
        cycle: { by: ["id", "parentId"], set: "looped", using: "path" },
      },
    );
    expectTypeOf<Col<typeof tree.looped>>().toEqualTypeOf<{ type: boolean; tables: "tree" }>();
    expectTypeOf<Col<typeof tree.seq>["type"]>().toEqualTypeOf<unknown>();
    expectTypeOf<Col<typeof tree.path>["type"]>().toEqualTypeOf<unknown>();
    expectTypeOf<Col<typeof tree.id>>().toEqualTypeOf<{ type: number; tables: "tree" }>();
    // A wrong option is reported on the step argument (as a wrong
    // `distinct` is): the same calls with right options compile above.
    Query.recursive(
      "t2",
      base,
      // @ts-expect-error SEARCH BY takes the CTE's fields ("name" is not one)
      (self) => db.select({ id: self.id, parentId: self.parentId }).from(self),
      { search: { first: "depth", by: ["name"], set: "seq" } },
    );
    Query.recursive(
      "t3",
      base,
      // @ts-expect-error the added column's name ("id") is taken
      (self) => db.select({ id: self.id, parentId: self.parentId }).from(self),
      { cycle: { by: ["id"], set: "id", using: "path" } },
    );
    // SQLite has no SEARCH or CYCLE.
    const lbase = ldb.select({ id: notes.id }).from(notes);
    Query.recursive(
      "t4",
      lbase,
      // @ts-expect-error not on SQLite tables
      (self) => ldb.select({ id: self.id }).from(self),
      { search: { first: "depth", by: ["id"], set: "seq" } },
    );
    Query.recursive("t5", lbase, (self) => ldb.select({ id: self.id }).from(self), {
      distinct: true,
    });
  });
};
