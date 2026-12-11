import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { Plv8, Plv8Effect } from "../src/index.ts";

interface Fake {
  readonly executed: Array<readonly [string, ReadonlyArray<unknown>]>;
  readonly logs: Array<readonly [number, string]>;
  /** Statements rolled back by a subtransaction. */
  readonly rolledBack: Array<string>;
}

/** A plv8 global: `execute` answers from `rows`, or throws for statements containing "fail". */
const fake = (rows: ReadonlyArray<Record<string, unknown>> = []): Fake => {
  const state: Fake = { executed: [], logs: [], rolledBack: [] };
  const api: Partial<Plv8.Api> = {
    execute: (sql, args = []) => {
      if (sql.includes("fail")) {
        throw Object.assign(new Error("duplicate key"), {
          sqlerrcode: "23505",
          constraint_name: "posts_slug_key",
        });
      }
      state.executed.push([sql, args]);
      return sql.startsWith("UPDATE") ? 1 : [...rows];
    },
    elog: (level, ...message) => state.logs.push([level, message.join(" ")]),
    subtransaction: <A>(f: () => A): A => {
      const mark = state.executed.length;
      try {
        return f();
      } catch (error) {
        state.rolledBack.push(...state.executed.splice(mark).map(([sql]) => sql));
        throw error;
      }
    },
  };
  (globalThis as { plv8?: unknown }).plv8 = api;
  return state;
};

afterEach(() => {
  delete (globalThis as { plv8?: unknown }).plv8;
});

type Sig<I> = Plv8.Signature<I>;

describe("Plv8", () => {
  it("implement is the function itself, typed by the declaration", () => {
    const f = Plv8.implement<Sig<(args: { readonly n: number }) => number>>(({ n }) => n * 2);
    expect(f({ n: 21 })).toBe(42);
  });

  it("explains being run outside PL/v8", () => {
    expect(() => Plv8.api()).toThrow("not running inside PL/v8");
  });
});

describe("Plv8Effect", () => {
  it("runs statements through plv8.execute, with $n placeholders", () => {
    const state = fake([{ id: 1 }]);
    const f = Plv8Effect.implement<Sig<(args: { readonly id: number }) => number>>(({ id }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          id: number;
        }>`SELECT id FROM posts WHERE id = ${id} AND ${sql.in("x", [1, 2])}`;
        yield* sql`UPDATE posts SET title = ${"t"}`;
        return rows.length;
      }),
    );
    expect(f({ id: 7 })).toBe(1);
    expect(state.executed).toEqual([
      [`SELECT id FROM posts WHERE id = $1 AND "x" IN ($2,$3)`, [7, 1, 2]],
      [`UPDATE posts SET title = $1`, ["t"]],
    ]);
  });

  it("classifies the database's errors, and rethrows the original when the program fails", () => {
    fake();
    const caught = Plv8Effect.runSync(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`INSERT fail`.pipe(Effect.flip);
      }),
    );
    expect(caught.reason._tag).toBe("UniqueViolation");
    expect((caught.reason as { constraint?: string }).constraint).toBe("posts_slug_key");

    expect(() =>
      Plv8Effect.runSync(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`INSERT fail`)),
    ).toThrow(expect.objectContaining({ sqlerrcode: "23505" }));
  });

  it("throws an Error for other failures", () => {
    fake();
    expect(() => Plv8Effect.runSync(Effect.fail("nope"))).toThrow("nope");
    expect(() => Plv8Effect.runSync(Effect.fail(new RangeError("too big")))).toThrow(RangeError);
  });

  it("rolls back a failed subtransaction and goes on", () => {
    const state = fake();
    const result = Plv8Effect.runSync(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const failed = yield* Plv8Effect.subtransaction(
          Effect.gen(function* () {
            yield* sql`SELECT 1`;
            yield* sql`INSERT fail`;
          }),
        ).pipe(
          Effect.as(false),
          Effect.catch(() => Effect.succeed(true)),
        );
        yield* sql`SELECT 2`;
        return failed;
      }),
    );
    expect(result).toBe(true);
    expect(state.rolledBack).toEqual(["SELECT 1"]);
    expect(state.executed.map(([sql]) => sql)).toEqual(["SELECT 2"]);
  });

  it("logs through plv8.elog, errors as warnings", () => {
    const state = fake();
    Plv8Effect.runSync(
      Effect.gen(function* () {
        yield* Effect.logInfo("hello", { n: 1 });
        yield* Effect.logWarning("careful");
        yield* Effect.logError("bad");
      }),
    );
    expect(state.logs).toEqual([
      [Plv8.Level.INFO, `hello {"n":1}`],
      [Plv8.Level.WARNING, "careful"],
      [Plv8.Level.WARNING, "bad"],
    ]);
  });

  it("fails the call on an asynchronous effect: PL/v8 has no event loop", () => {
    fake();
    expect(() => Plv8Effect.runSync(Effect.sleep("1 millis"))).toThrow();
  });
});
