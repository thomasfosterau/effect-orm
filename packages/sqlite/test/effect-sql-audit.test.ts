// Probes for docs/effect-sql-audit.md: how query builders compose with
// effect/sql as it stands. Each test pins today's behaviour.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { Client, eq } from "@effect-orm/core";
import { Migrator, SqliteClient } from "../src/index.ts";
import { app, users } from "./schema.ts";

const run = <A, E>(
  effect: Effect.Effect<A, E, Reactivity.Reactivity | SqlClient.SqlClient | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqliteClient.make({ filename: ":memory:" });
      return yield* effect.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

const setup = Effect.gen(function* () {
  yield* Migrator.apply(app);
  return { db: yield* Client.make(app), sql: yield* SqlClient.SqlClient };
});

describe("effect/sql composition", () => {
  it("builders join a transaction opened with the environment's SqlClient", () =>
    run(
      Effect.gen(function* () {
        const { db, sql } = yield* setup;
        const exit = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.insert(users).values({ name: "Ada", email: "a@x" });
              return yield* Effect.fail("boom");
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* db.select().from(users)).toEqual([]);
      }),
    ));

  it("builder writes do not invalidate sql.reactive queries keyed on the table", () =>
    run(
      Effect.gen(function* () {
        const { db, sql } = yield* setup;
        const seen: Array<number> = [];
        const fiber = yield* sql.reactive(["users"], db.select({ id: users.id }).from(users)).pipe(
          Stream.tap((rows) => Effect.sync(() => seen.push(rows.length))),
          Stream.take(2),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Effect.sleep("10 millis");
        yield* db.insert(users).values({ name: "Ada", email: "a@x" });
        yield* Effect.sleep("10 millis");
        expect(seen).toEqual([0]); // no refresh from the builder's write
        yield* Reactivity.invalidate(["users"]);
        yield* Fiber.join(fiber);
        expect(seen).toEqual([0, 1]);
      }),
    ));

  it("PoC: a compiled builder query can become an effect/sql Fragment", () =>
    run(
      Effect.gen(function* () {
        const { db, sql } = yield* setup;
        yield* db.insert(users).values([
          { name: "Ada", email: "a@x" },
          { name: "Bob", email: "b@x" },
        ]);
        const q = db.select({ id: users.id }).from(users).where(eq(users.name, "Ada"));
        // toSQL() params are not encoded; fine for this probe (a string).
        const { sql: text, params } = q.toSQL();
        const fragment = Statement.fragment([Statement.literal(text, params)]);
        const rows = yield* sql`SELECT count(*) AS n FROM (${fragment}) AS sub`;
        expect(rows).toEqual([{ n: 1 }]);
      }),
    ));

  it("Statement.stream is not implemented by @effect/sql-sqlite-node (pg uses a cursor)", () =>
    run(
      Effect.gen(function* () {
        const { db, sql } = yield* setup;
        yield* db.insert(users).values({ name: "Ada", email: "a@x" });
        const { sql: text, params } = db.select({ name: users.name }).from(users).toSQL();
        const exit = yield* sql.unsafe(text, params).stream.pipe(Stream.runDrain, Effect.exit);
        expect(Exit.hasDies(exit)).toBe(true);
      }),
    ));

  it("SqlClient.SafeIntegers makes integer columns fail to decode", () =>
    run(
      Effect.gen(function* () {
        const { db } = yield* setup;
        yield* db.insert(users).values({ name: "Ada", email: "a@x" });
        const err = yield* db
          .select({ id: users.id })
          .from(users)
          .pipe(Effect.provideService(SqlClient.SafeIntegers, true), Effect.flip);
        expect(err._tag).toBe("DecodeError");
      }),
    ));

  it("SqlError reasons reach the caller unchanged (UniqueViolation)", () =>
    run(
      Effect.gen(function* () {
        const { db } = yield* setup;
        yield* db.insert(users).values({ name: "Ada", email: "a@x" });
        const err = yield* db.insert(users).values({ name: "Ada", email: "a@x" }).pipe(Effect.flip);
        expect(err._tag).toBe("SqlError");
        expect((err as any).reason._tag).toBe("UniqueViolation");
      }),
    ));
});
