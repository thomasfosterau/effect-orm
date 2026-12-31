/**
 * Row-level security defaults that fail closed: settings scoped to a
 * transaction, policies that refuse a table without row-level security, and
 * tables that hold their owner to their policies.
 */
import * as TestPglite from "./pglite.ts";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Dialect, eq, Table } from "@thomasfosterau/effect-orm";
import type { Expr } from "@thomasfosterau/effect-orm/Expr";
import { Column, Policy, Postgres, Table as PgTable } from "../src/index.ts";
import * as Predicate from "effect/Predicate";

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(TestPglite.layer({})));

const sqlOf = (expr: Expr<unknown, string>) =>
  new Dialect.Compiler(Dialect.postgres, true).node(expr.node);

const appUser = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ v: Option.Option<string> }>`SELECT current_setting('app.user', true) AS v`,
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

  it.effect("withSettings sets every parameter in one statement", () =>
    run(
      Effect.gen(function* () {
        const spans: Array<Tracer.Span> = [];
        const base = yield* Effect.tracer;
        const tracer = Tracer.make({
          span(options) {
            const span = base.span(options);
            spans.push(span);
            return span;
          },
          context: base.context,
        });
        const both = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              user: string;
              tenant: string;
            }>`SELECT current_setting('app.user') AS user, current_setting('app.tenant') AS tenant`,
        );
        const rows = yield* Effect.withTracer(
          Postgres.withSettings(both, { "app.user": "ann", "app.tenant": "t1" }),
          tracer,
        );
        expect(rows[0]).toEqual({ user: "ann", tenant: "t1" });
        const statements = spans.flatMap((span) => {
          const text = span.attributes.get("db.query.text");
          return Predicate.isString(text) && text.startsWith("SELECT") ? [text] : [];
        });
        expect(statements).toHaveLength(2);
        expect(statements[0]).toBe("SELECT set_config($1, $2, true), set_config($3, $4, true)");
      }),
    ),
  );

  it.effect("withSettings sets parameters for its transaction only", () =>
    run(
      Effect.gen(function* () {
        const inside = yield* Postgres.withSettings(appUser, { "app.user": "ann" });
        expect(inside).toBe("ann");
        // Once the transaction ends, the next statement on the connection doesn't see it.
        expect(yield* appUser).not.toBe("ann");
      }),
    ),
  );
});

const rls = (anyTable: Table.AnyTable) => Table.meta(anyTable).options?.["rowLevelSecurity"];

describe("policies", () => {
  const columns = { id: Column.integer(), owner: Column.text() };

  it("refuse a table without row-level security", () => {
    const plain = Table.make("notes", columns);
    expect(() =>
      Policy.make("own", plain, { using: (table) => eq(table.owner, Postgres.currentUser()) }),
    ).toThrow(/has no row-level security/);
    const secured = PgTable.rowLevelSecurity(plain);
    expect(() =>
      Policy.make("own", secured, { using: (table) => eq(table.owner, Postgres.currentUser()) }),
    ).not.toThrow();
  });

  it("hold the table's owner to them unless force is off", () => {
    expect(rls(PgTable.rowLevelSecurity(Table.make("a", columns)))).toEqual({ force: true });
    expect(rls(PgTable.rowLevelSecurity(Table.make("b", columns), { force: false }))).toEqual({
      force: false,
    });
  });
});
