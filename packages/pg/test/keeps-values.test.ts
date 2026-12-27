import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { keepsValues } from "../src/internal/keeps-values.ts";
import { layer } from "./pglite.ts";

/** [before, after, a value of `before` that is hard to keep] */
const kept = [
  ["smallint", "integer", "-32768"],
  ["integer", "bigint", "2147483647"],
  ["bigint", "numeric", "9223372036854775807"],
  ["integer", "numeric(12, 2)", "2147483647"],
  ["numeric(10, 0)", "bigint", "9999999999"],
  ["numeric(6, 2)", "numeric(9, 3)", "1234.56"],
  ["numeric(6, 2)", "numeric", "1234.56"],
  ["smallint", "real", "32767"],
  ["integer", "double precision", "2147483647"],
  ["real", "double precision", "0.1"],
  ["double precision", "text", "0.1234567890123456"],
  ["varchar(5)", "varchar(9)", "abc  "],
  ["character varying(5)", "varchar", "abc  "],
  ["varchar(5)", "text", "abc  "],
  ["text", "varchar", " a "],
  ["char(5)", "text", "abc"],
  ["boolean", "integer", "true"],
  ["date", "timestamp", "2024-02-29"],
  ["timestamp(3)", "timestamp", "2024-02-29 01:02:03.456"],
  ["jsonb", "json", '{"a": 1.10}'],
  ["uuid", "text", "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"],
  ["bytea", "text", "\\\\x00ff"],
  ["cidr", "inet", "10.0.0.0/8"],
  ["integer[]", "bigint[]", "{1,2147483647}"],
  ["varchar(3)[]", "text[]", "{abc,NULL}"],
] as const;

const lost = [
  ["double precision", "integer", "1.75"],
  ["double precision", "real", "0.1234567890123456"],
  ["bigint", "double precision", "9007199254740993"],
  ["integer", "real", "16777217"],
  ["numeric", "numeric(6, 2)", "1.005"],
  ["numeric(6, 2)", "numeric(6, 1)", "1.25"],
  ["numeric(6, 2)", "integer", "1.25"],
  ["varchar(20)", "varchar(3)", "abcdef"],
  ["text", "varchar(3)", "abcdef"],
  ["text", "integer", "007"],
  ["integer", "boolean", "7"],
  ["timestamptz", "date", "2024-02-29 01:02:03+00"],
  ["timestamp", "timestamp(0)", "2024-02-29 01:02:03.456"],
  ["json", "jsonb", '{"a": 1, "a": 2}'],
  ["double precision[]", "integer[]", "{1.75}"],
] as const;

describe("keepsValues", () => {
  it.effect("agrees with what Postgres's casts do to hard values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // What the migrator runs, `value::after`, and back.
      const survives = Effect.fnUntraced(function* (before: string, after: string, value: string) {
        const cast = `$1::text::${before}`;
        const [row] = yield* sql.unsafe<{ same: boolean }>(
          `SELECT (${cast})::${after}::${before}::text = (${cast})::text AS same`,
          [value],
        );

        return [`${before} to ${after}`, row?.same];
      });
      const real = yield* Effect.forEach(
        [...kept, ...lost],
        ([before, after, value]) => survives(before, after, value),
        { concurrency: 1 },
      );
      const said = [...kept, ...lost].map(([before, after]) => [
        `${before} to ${after}`,
        keepsValues(before, after),
      ]);
      expect(said).toEqual(real);
    }).pipe(Effect.provide(layer())),
  );

  it("takes a cast it does not know to lose values", () => {
    expect(keepsValues('"mood"', "text")).toBe(true);
    expect(keepsValues("text", '"mood"')).toBe(false);
    expect(keepsValues("integer", "integer[]")).toBe(false);
  });
});
