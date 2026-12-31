import { PgliteClient } from "@effect/sql-pglite";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import { Client, Database, Expr, Table } from "@thomasfosterau/effect-orm";
import { Column } from "@thomasfosterau/effect-orm-pg";
import { QueryTags } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(PgliteClient.layer({})));

/** The statement text Postgres received. */
const currentQuery = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql<{ q: string }>`SELECT current_query() AS q`.pipe(Effect.map((rows) => rows[0]?.q ?? "")),
);

/** Why PlanetScale would reject the tag, or "" when it would accept it. */
const reason = (key: string, value: string) =>
  Option.getOrElse(QueryTags.invalid(key, value), () => "");

describe("QueryTags", () => {
  it("renders SQLCommenter comments, sorted and URL-encoded", () => {
    expect(QueryTags.comment({})).toBe("");
    expect(QueryTags.comment({ route: "api/export", app: "web" })).toBe(
      "/*app='web',route='api%2Fexport'*/",
    );
  });

  it("checks tags against PlanetScale's rules", () => {
    expect(QueryTags.invalid("route", "api/export:v2")).toEqual(Option.none());
    expect(reason("route", "a b")).toMatch(/value/);
    expect(reason("ro ute", "x")).toMatch(/key/);
    expect(reason("k".repeat(66), "x")).toMatch(/65 bytes/);
    expect(() => QueryTags.layer({ app: "has space" })).toThrow(QueryTags.InvalidTagError);
  });

  it.effect("appends the tags to raw statements", () =>
    run(
      Effect.gen(function* () {
        expect(yield* currentQuery).toBe("SELECT current_query() AS q");
        const tagged = yield* currentQuery.pipe(Effect.provide(QueryTags.layer({ app: "web" })));
        expect(tagged).toBe("SELECT current_query() AS q /*app='web'*/");
      }),
    ),
  );

  it.effect("adds tags for a part of the program, later tags winning", () =>
    run(
      Effect.gen(function* () {
        const query = yield* currentQuery.pipe(
          QueryTags.tagged({ route: "export", app: "worker" }),
          Effect.provide(QueryTags.layer({ app: "web" })),
        );
        expect(query).toBe("SELECT current_query() AS q /*app='worker',route='export'*/");
        const failed = yield* Effect.flip(currentQuery.pipe(QueryTags.tagged({ route: "a b" })));
        expect(failed._tag).toBe("InvalidTagError");
      }),
    ),
  );

  it.effect("tags effect-orm's builder queries", () =>
    run(
      Effect.gen(function* () {
        const notes = Table.make("notes", { id: Column.integer(), body: Column.text() });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE notes (id int, body text)`;
        const db = yield* Client.make(Database.make("app", { notes }));
        yield* sql`INSERT INTO notes VALUES (1, 'a')`;
        const [row] = yield* db
          .select({ q: Expr.sql`current_query()`.as(Schema.String) })
          .from(notes)
          .pipe(
            QueryTags.tagged({ route: "notes" }),
            Effect.provide(QueryTags.layer({ app: "web" })),
          );
        assert.isDefined(row);
        expect(row.q).toMatch(/^SELECT .* FROM "notes" \/\*app='web',route='notes'\*\/$/);
      }),
    ),
  );

  it.effect("adds the statement span's traceparent when asked", () =>
    run(
      Effect.gen(function* () {
        const query = yield* currentQuery.pipe(
          Effect.provide(QueryTags.layer({ app: "web" }, { traceparent: true })),
        );
        expect(query).toMatch(
          /^SELECT current_query\(\) AS q \/\*app='web',traceparent='00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]'\*\/$/,
        );
      }),
    ),
  );
});
