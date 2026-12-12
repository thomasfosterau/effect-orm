/**
 * Type-level tests for writes that read other tables, checked by
 * `vp check` (the runtime body is empty): `insert(...).select(query)`,
 * `update(...).from(...)` and `deleteFrom(...).using(...)`; and the dialects'
 * conflict clauses (`INSERT OR ...`, `ON CONFLICT ON CONSTRAINT`).
 */
import { describe, it } from "vite-plus/test";
import { and, type Client, Column, Database, eq, Table } from "@thomasfosterau/effect-orm";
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
const notes = Sqlite.Table.make("notes", {
  id: Sqlite.Column.integer(),
  userId: Sqlite.Column.integer(),
});
const app = Database.make("app", users, archive, posts, pgUsers, pgPosts, notes);
declare const db: Client.Client<typeof app>;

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
};
