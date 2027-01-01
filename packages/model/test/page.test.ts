import { PgliteClient } from "@effect/sql-pglite";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, expect, it } from "@effect/vitest";
import {
  asc,
  Client,
  Column,
  Database,
  desc,
  Dialect,
  sql,
  Table,
} from "@thomasfosterau/effect-orm";
import * as Pg from "@thomasfosterau/effect-orm-pg";
import * as Sqlite from "@thomasfosterau/effect-orm-sqlite";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { SqlClient, SqlError } from "effect/sql";
import { Page, Sort } from "../src/index.ts";

const items = Table.make("items", {
  id: Column.integer().primaryKey(),
  title: Column.text(),
  rating: Column.integer().nullable(),
  at: Column.timestamp(),
  seenAt: Column.timestamp().nullable().named("seen_at"),
});
const app = Database.make("app", items);

const instant = (millis: number) => DateTime.makeUnsafe(millis);
const rows = Array.makeBy(11, (index) => ({
  id: index + 1,
  title: index % 3 === 0 ? "same" : `title ${index % 4}`,
  rating: index % 3 === 1 ? Option.none() : Option.some(index % 2),
  at: instant(1_700_000_000_000 + (index % 4)),
  seenAt: index % 2 === 0 ? Option.none() : Option.some(instant(1_700_000_000_000 + (index % 5))),
}));

const orders: ReadonlyArray<readonly [string, ReadonlyArray<Sort.OrderTerm<"items">>]> = [
  ["a bare column", [items.id]],
  ["ties, one direction", [desc(items.title), desc(items.id)]],
  ["mixed directions", [asc(items.title), desc(items.at), asc(items.id)]],
  ["a nullable column ascending", [asc(items.rating), asc(items.id)]],
  ["a nullable column descending", [desc(items.rating), desc(items.id)]],
  ["NULLs first", [asc(items.rating, { nulls: "first" }), desc(items.id)]],
  ["NULLs last, descending", [desc(items.rating, { nulls: "last" }), asc(items.id)]],
  ["a nullable date behind another term", [asc(items.title), desc(items.seenAt), asc(items.id)]],
];

/** Every page of `order`, two rows at a time. */
const walk = (db: Client.AnyDatabaseClient, order: ReadonlyArray<Sort.OrderTerm<"items">>) => {
  const keyset = Page.keyset(order);
  return Stream.paginate(Option.none<string>(), (cursor) =>
    Effect.gen(function* () {
      const after = yield* Effect.transposeOption(Option.map(cursor, keyset.after));
      const page = yield* db
        .select({ id: items.id, cursor: keyset.key })
        .from(items)
        .where(Option.getOrUndefined(after))
        .orderBy(...keyset.orderBy)
        .limit(2);

      return [
        Array.map(page, ({ id }) => id),
        Option.map(Array.last(page), (row) => Option.some(keyset.cursor(row.cursor))),
      ] as const;
    }),
  ).pipe(Stream.runCollect);
};

const whole = (db: Client.AnyDatabaseClient, order: ReadonlyArray<Sort.OrderTerm<"items">>) =>
  db
    .select({ id: items.id })
    .from(items)
    .orderBy(...Page.keyset(order).orderBy)
    .pipe(Effect.map(Array.map(({ id }) => id)));

const databases: ReadonlyArray<{
  readonly name: string;
  readonly layer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>;
  readonly migrator: Pick<typeof Pg.Migrator, "apply">;
}> = [
  {
    name: "SQLite",
    layer: SqliteClient.layer({ filename: ":memory:" }),
    migrator: Sqlite.Migrator,
  },
  { name: "PGlite", layer: PgliteClient.layer(), migrator: Pg.Migrator },
];

describe.each(databases)("paging on $name", ({ layer, migrator }) => {
  it.layer(layer)((shared) => {
    shared.effect.each(orders)("walks every row once by %s", ([, order]) =>
      Effect.gen(function* () {
        yield* migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(items).values(rows).onConflictDoNothing();
        const expected = yield* whole(db, order);
        expect(expected).toHaveLength(rows.length);
        expect(yield* walk(db, order)).toEqual(expected);
      }),
    );

    shared.effect("counts every match beside an offset page", () =>
      Effect.gen(function* () {
        yield* migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db.insert(items).values(rows).onConflictDoNothing();
        const query = db
          .select({ id: items.id, ...Page.total })
          .from(items)
          .orderBy(items.id);
        const page = (offset: number) =>
          Effect.map(query.limit(2).offset(offset), (found) => Page.offset(found, ({ id }) => id));
        expect(yield* page(2)).toEqual({ items: [3, 4], total: rows.length });
        expect(yield* page(100)).toEqual({ items: [], total: 0 });
      }),
    );
  });
});

describe("Page.keyset", () => {
  it.effect("tells apart rows Postgres stores microseconds apart", () =>
    Effect.gen(function* () {
      yield* Pg.Migrator.apply(app);
      const db = yield* Client.make(app);
      yield* db.insert(items).values(rows);
      yield* db.execute(
        sql`UPDATE ${items} SET "at" = timestamptz '2024-01-01 00:00:00Z' + "id" * interval '1 microsecond'`,
      );
      expect(yield* walk(db, [desc(items.at), desc(items.id)])).toEqual(
        Array.reverse(Array.map(rows, ({ id }) => id)),
      );
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  it.effect("compares one row value when no term is NULL and all go one way", () =>
    Effect.gen(function* () {
      const keyset = Page.keyset([desc(items.title), desc(items.id)]);
      const condition = yield* keyset.after(keyset.cursor({ k0: "b", k1: 3 }));
      const query = (yield* Client.make(app)).select({ id: items.id }).from(items).where(condition);
      expect(query.toSQL(Dialect.postgres).sql).toContain(
        `("items"."title", "items"."id") < ($1, $2)`,
      );
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  it.effect.each<readonly [string, string]>([
    ["garbage", "%%%"],
    ["text that isn't a cursor", "bm90IGpzb24"],
    ["a cursor for another order", Page.keyset([desc(items.id)]).cursor({ k0: 1 })],
    ["a cursor for another column", Page.keyset([items.rating]).cursor({ k0: Option.some(1) })],
  ])("refuses %s", ([, cursor]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(Page.keyset([items.id]).after(cursor));
      expect(error).toBeInstanceOf(Page.InvalidCursorError);
    }),
  );
});
