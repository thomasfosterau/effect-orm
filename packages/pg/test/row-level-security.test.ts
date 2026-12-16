/**
 * Row-level security defaults that fail closed: settings scoped to a
 * transaction, policies that refuse a table without row-level security, and
 * tables that hold their owner to their policies.
 */
import * as TestPglite from "./pglite.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { Dialect, eq, Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column, Policy, Postgres, Table as PgTable } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestPglite.layer({}))));

const sqlOf = (e: Expr<unknown, string>) =>
  new Dialect.Compiler(Dialect.postgres, true).node(e.node);

const appUser = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ v: string | null }>`SELECT current_setting('app.user', true) AS v`,
    (rows) => rows[0]?.v ?? null,
  ),
);

describe("settings", () => {
  it("setConfig lasts for the transaction unless the session is asked for", () => {
    expect(sqlOf(Postgres.setConfig("app.user", "ann"))).toBe(
      `set_config('app.user', 'ann', true)`,
    );
    expect(sqlOf(Postgres.setConfig("app.user", "ann", { session: true }))).toBe(
      `set_config('app.user', 'ann', false)`,
    );
  });

  it("withSettings sets parameters for its transaction only", () =>
    run(
      Effect.gen(function* () {
        const inside = yield* Postgres.withSettings(appUser, { "app.user": "ann" });
        expect(inside).toBe("ann");
        // Once the transaction ends, the next statement on the connection doesn't see it.
        expect(yield* appUser).not.toBe("ann");
      }),
    ));
});

describe("policies", () => {
  const columns = { id: Column.integer(), owner: Column.text() };

  it("refuse a table without row-level security", () => {
    const plain = Table.make("notes", columns);
    expect(() =>
      Policy.make("own", plain, { using: (t) => eq(t.owner, Postgres.currentUser()) }),
    ).toThrow(/has no row-level security/);
    const secured = PgTable.rowLevelSecurity(plain);
    expect(() =>
      Policy.make("own", secured, { using: (t) => eq(t.owner, Postgres.currentUser()) }),
    ).not.toThrow();
  });

  it("hold the table's owner to them unless force is off", () => {
    const rls = (t: Table.AnyTable) => Table.meta(t).options?.["rowLevelSecurity"];
    expect(rls(PgTable.rowLevelSecurity(Table.make("a", columns)))).toEqual({ force: true });
    expect(rls(PgTable.rowLevelSecurity(Table.make("b", columns), { force: false }))).toEqual({
      force: false,
    });
  });
});
