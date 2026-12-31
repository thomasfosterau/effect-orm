/**
 * Type-level tests for writes that read other tables, checked by
 * `vp check` (the runtime body is empty): `insert(...).select(query)`,
 * `update(...).from(...)` and `deleteFrom(...).using(...)`; and the dialects'
 * conflict clauses (`INSERT OR ...`, `ON CONFLICT ON CONSTRAINT`); and
 * Postgres `MERGE`.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expectTypeOf, it } from "vite-plus/test";
import type { MergeAction, TableNotInQuery } from "@thomasfosterau/effect-orm/Query";
import { and, type Client, Column, Database, eq, gt, Table } from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  bio: Column.text().nullable(),
});
const archive = Table.make("archive", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
  note: Column.text().nullable(),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id"),
  title: Column.text(),
});
const pgUsers = Pg.Table.make("pg_users", { id: Pg.Column.integer(), name: Pg.Column.text() });
const pgPosts = Pg.Table.make("pg_posts", {
  id: Pg.Column.integer(),
  authorId: Pg.Column.integer().named("author_id"),
});
const stock = Pg.Table.make("stock", {
  item: Pg.Column.text(),
  qty: Pg.Column.integer(),
  note: Pg.Column.text().nullable(),
});
const notes = Sqlite.Table.make("notes", {
  id: Sqlite.Column.integer(),
  userId: Sqlite.Column.integer(),
});
const app = Database.make("app", users, archive, posts, pgUsers, pgPosts, stock, notes);
declare const db: Client.Client<typeof app>;

/** What running a query needs: never when it is runnable. */
type Requires<Q> = Q extends { asEffect(): Effect.Effect<any, any, infer R> } ? R : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("write types", () => {
  it("compiles", () => {});
});

export const writeTypeTests = () => {
  check("insert(...).select: fields are the table's columns, with their types", () => {
    db.insert(archive).select(db.select({ name: users.name, note: users.bio }).from(users));
    // Optional columns may be left out.
    db.insert(archive).select(db.select({ name: users.name }).from(users));
    // @ts-expect-error a required column is missing
    db.insert(archive).select(db.select({ note: users.bio }).from(users));
    // @ts-expect-error a nullable value can't go into a NOT NULL column
    db.insert(archive).select(db.select({ name: users.bio }).from(users));
    // @ts-expect-error a number is not text
    db.insert(archive).select(db.select({ name: users.id }).from(users));
    // @ts-expect-error not a column of archive
    db.insert(archive).select(db.select({ name: users.name, extra: users.id }).from(users));
  });

  check("insert(...).select: the query must be runnable on its own", () => {
    // @ts-expect-error posts is selected but not in FROM
    db.insert(archive).select(db.select({ name: posts.title }).from(users));
    const correlated = db
      .select({ name: posts.title })
      .from(posts)
      .correlate(users)
      .where(eq(posts.authorId, users.id));
    // @ts-expect-error a correlated subquery reads a table this statement lacks
    db.insert(archive).select(correlated);
  });

  check("update(...).from: set and where may read the other table", () => {
    db.update(posts).from(users).set({ title: users.name }).where(eq(posts.authorId, users.id));
    // @ts-expect-error without from, users is not in scope
    db.update(posts).set({ title: users.name }).all();
    db.update(posts)
      .from(users)
      // @ts-expect-error a nullable value can't go into a NOT NULL column
      .set({ title: users.bio })
      .all();
    db.update(posts)
      .from(users)
      .set({ title: "x" })
      // @ts-expect-error archive is not in this statement
      .where(eq(archive.id, posts.id));
    // @ts-expect-error the updated table can't be in FROM again
    db.update(posts).from(posts);
  });

  check("deleteFrom(...).using is Postgres only", () => {
    db.deleteFrom(pgPosts)
      .using(pgUsers)
      .where(and(eq(pgPosts.authorId, pgUsers.id), eq(pgUsers.name, "Bob")));
    // @ts-expect-error DELETE ... USING is Postgres only
    db.deleteFrom(notes).using(users);
    // @ts-expect-error not on portable tables either
    db.deleteFrom(posts).using(users);
  });

  check("INSERT OR ... and UPDATE OR ... are SQLite only", () => {
    db.insert(notes).values({ id: 1, userId: 1 }).or("replace");
    db.insert(notes).values({ id: 1, userId: 1 }).or("ignore").returning();
    db.update(notes).set({ userId: 2 }).where(eq(notes.id, 1)).or("ignore");
    // @ts-expect-error not an action
    db.insert(notes).values({ id: 1, userId: 1 }).or("skip");
    // @ts-expect-error INSERT OR ... is SQLite only
    db.insert(pgUsers).values({ id: 1, name: "a" }).or("ignore");
    // @ts-expect-error INSERT OR ... is SQLite only (not portable either)
    db.insert(users).values({ name: "a" }).or("ignore");
    // @ts-expect-error UPDATE OR ... is SQLite only
    db.update(pgUsers).set({ name: "a" }).all().or("ignore");
  });

  check("ON CONFLICT ON CONSTRAINT is Postgres only", () => {
    db.insert(pgUsers)
      .values({ id: 1, name: "a" })
      .onConflictDoNothing({ target: { constraint: "pg_users_pkey" } });
    db.insert(pgUsers)
      .values({ id: 1, name: "a" })
      .onConflictDoUpdate({ target: { constraint: "pg_users_pkey" }, set: { name: "b" } });
    db.insert(notes)
      .values({ id: 1, userId: 1 })
      // @ts-expect-error a constraint target is Postgres only
      .onConflictDoNothing({ target: { constraint: "notes_pkey" } });
    db.insert(users)
      .values({ name: "a" })
      // @ts-expect-error not on portable tables either
      .onConflictDoUpdate({ target: { constraint: "users_pkey" }, set: { name: "b" } });
  });

  check("MERGE: Postgres only, with each clause's scope", () => {
    const mergeQuery = db
      .mergeInto(stock)
      .using(pgUsers, eq(stock.item, pgUsers.name))
      .whenMatched(gt(stock.qty, pgUsers.id))
      .delete()
      .whenMatched()
      .update({ qty: pgUsers.id, note: Option.none() })
      .whenNotMatched(gt(pgUsers.id, 0))
      .insert({ item: pgUsers.name, qty: pgUsers.id })
      .whenNotMatchedBySource(gt(stock.qty, 0))
      .update({ qty: 0 })
      .whenNotMatchedBySource()
      .doNothing();
    mergeQuery.returning({ item: stock.item, action: Pg.Postgres.mergeAction() }).pipe(
      Effect.map((rows) => {
        const action: "INSERT" | "UPDATE" | "DELETE" = Array.getUnsafe(rows, 0).action;
        const item: string = Array.getUnsafe(rows, 0).item;
        return [action, item];
      }),
    );
    // A subquery source.
    const src = db.select({ name: pgUsers.name, n: pgUsers.id }).from(pgUsers).as("src");
    db.mergeInto(stock)
      .using(src, eq(stock.item, src.name))
      .whenNotMatched()
      .insert({ item: src.name, qty: src.n });

    // @ts-expect-error MERGE is Postgres only
    db.mergeInto(users);
    // @ts-expect-error MERGE is Postgres only (SQLite)
    db.mergeInto(notes);
    // @ts-expect-error a SQLite source in a MERGE
    db.mergeInto(stock).using(notes, eq(stock.qty, notes.id));
    // @ts-expect-error ON may read only the target and the source
    db.mergeInto(stock).using(pgUsers, eq(stock.qty, pgPosts.id));
    // Not runnable before a WHEN clause.
    // @ts-expect-error no WHEN clause yet
    db.mergeInto(stock).using(pgUsers, eq(stock.item, pgUsers.name)).asEffect();
    const using = db.mergeInto(stock).using(pgUsers, eq(stock.item, pgUsers.name));
    // @ts-expect-error a NOT MATCHED condition can't read the target
    using.whenNotMatched(gt(stock.qty, 0));
    // @ts-expect-error a NOT MATCHED insert can't read the target
    using.whenNotMatched().insert({ item: stock.item, qty: 1 });
    // @ts-expect-error a required column is missing
    using.whenNotMatched().insert({ item: pgUsers.name });
    // @ts-expect-error a number is not text
    using.whenMatched().update({ item: pgUsers.id });
    // @ts-expect-error a NOT MATCHED BY SOURCE condition can't read the source
    using.whenNotMatchedBySource(gt(pgUsers.id, 0));
    // @ts-expect-error a NOT MATCHED BY SOURCE update can't read the source
    using.whenNotMatchedBySource().update({ qty: pgUsers.id });
    // @ts-expect-error a NOT MATCHED row can't be updated
    using.whenNotMatched().update({ qty: 1 });
    // mergeAction() only in a MERGE's returning: a select with it can't run.
    const selected = db.select({ a: Pg.Postgres.mergeAction() }).from(stock);
    expectTypeOf<Requires<typeof selected>>().toEqualTypeOf<TableNotInQuery<MergeAction>>();
    // @ts-expect-error nor in other writes' returning
    db.update(stock).set({ qty: 1 }).all().returning({ a: Pg.Postgres.mergeAction() });
  });
};
