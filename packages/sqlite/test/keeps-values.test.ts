import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { keepsValues } from "../src/Ddl.ts";
import { layer } from "../src/Client.ts";

/** [before, after, a stored value that is hard to keep, whether it survives] */
const cases = [
  ["INTEGER", "TEXT", "9007199254740993", true],
  ["INTEGER", "NUMERIC", "9007199254740993", true],
  ["REAL", "INTEGER", "1.75", true],
  ["TEXT", "BLOB", "'007'", true],
  ["varchar(20)", "TEXT", "'007'", true],
  ["TEXT", "INTEGER", "'007'", false],
  ["TEXT", "NUMERIC", "'1.50'", false],
  ["INTEGER", "REAL", "9007199254740993", false],
] as const;

describe("keepsValues", () => {
  it.effect("agrees with what a table rebuild does to hard values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const survives = Effect.fnUntraced(function* ([
        before,
        after,
        value,
      ]: (typeof cases)[number]) {
        yield* sql.unsafe(`CREATE TABLE a (v ${before})`);
        yield* sql.unsafe(`CREATE TABLE b (v ${after})`);
        yield* sql.unsafe(`INSERT INTO a VALUES (${value})`);
        yield* sql.unsafe(`INSERT INTO b SELECT v FROM a`);
        const [row] = yield* sql.unsafe<{ same: number }>(
          `SELECT CAST(b.v AS TEXT) = CAST(a.v AS TEXT) AS same FROM a, b`,
        );
        yield* sql.unsafe(`DROP TABLE a`);
        yield* sql.unsafe(`DROP TABLE b`);

        return row?.same === 1;
      });
      expect(yield* Effect.forEach(cases, survives, { concurrency: 1 })).toEqual(
        cases.map(([, , , same]) => same),
      );
      expect(cases.map(([before, after]) => keepsValues(before, after))).toEqual(
        cases.map(([, , , same]) => same),
      );
    }).pipe(Effect.provide(layer({ filename: ":memory:" }))),
  );
});
