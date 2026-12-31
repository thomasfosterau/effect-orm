/**
 * `ATTACH DATABASE`: another SQLite file on the same connection, under a
 * schema name, with tables declared in it.
 *
 *     const archive = Attach.make("archive")
 *     const oldPosts = archive.table("posts", { id: Column.integer().primaryKey(), ... })
 *
 *     yield* archive.attach("archive.db")
 *     db.insert(oldPosts).select(db.select().from(posts).where(...))  // "archive"."posts"
 *     yield* archive.detach
 *
 * Queries name the attached tables `"archive"."posts"`. An attachment
 * belongs to one connection, so on a pooled client attach inside the
 * transaction that uses it. The migrator manages the main database only:
 * migrate the attached file with its own `Database` and client.
 */
import * as Effect from "effect/Effect";
import { DeclarationError } from "@thomasfosterau/effect-orm/DeclarationError";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Dialect } from "@thomasfosterau/effect-orm";
import * as Table from "./Table.ts";

export interface Attached<N extends string> {
  /** The schema name queries use. */
  readonly name: N;
  /** Declare a table of the attached database. */
  readonly table: ReturnType<typeof Table.makeIn>;
  /** `ATTACH DATABASE file AS name` (`":memory:"` for a fresh in-memory one). */
  readonly attach: (file: string) => Effect.Effect<void, SqlError, SqlClient.SqlClient>;
  /** `DETACH DATABASE name`. */
  readonly detach: Effect.Effect<void, SqlError, SqlClient.SqlClient>;
}

/** An attached database's declaration, by its schema name. */
export const make = <const N extends string>(name: N): Attached<N> => {
  if (name === "main" || name === "temp") {
    throw new DeclarationError({
      message: `"${name}" is SQLite's own schema name: attach under another one`,
    });
  }
  const quoted = Dialect.sqlite.quote(name);
  return {
    name,
    table: Table.makeIn(name),
    attach: (file) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.asVoid(sql.unsafe(`ATTACH DATABASE ? AS ${quoted}`, [file]).withoutTransform),
      ),
    detach: Effect.flatMap(SqlClient.SqlClient, (sql) =>
      Effect.asVoid(sql.unsafe(`DETACH DATABASE ${quoted}`).withoutTransform),
    ),
  };
};

/** The databases attached to this connection (`PRAGMA database_list`), main and temp included. */
export const list: Effect.Effect<
  ReadonlyArray<{ readonly name: string; readonly file: string }>,
  SqlError,
  SqlClient.SqlClient
> = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql.unsafe<{ name: string; file: string }>("PRAGMA database_list").withoutTransform,
    (rows) => rows.map((row) => ({ name: row.name, file: row.file })),
  ),
);
