/**
 * Property tests for the code that writes values and names into SQL text,
 * with the database as the oracle. Each runs a fixed seed, so a failure
 * replays.
 */
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe } from "vite-plus/test";
import { Database, Json, Table, eq } from "@thomasfosterau/effect-orm";
import { type Harness, rawQuery, setup, test } from "../harness.ts";

const runs = 100;

/** Fail the test with the shrunk counterexample when `property` doesn't hold. */
const check = <A, E, R>(
  arbitrary: Arbitrary.Arbitrary<A>,
  property: (value: A) => Effect.Effect<boolean, E, R>,
) =>
  Effect.flatMap(Arbitrary.checkEffect(arbitrary, property, { runs, seed: 1 }), (result) => {
    const failure = Arbitrary.formatCheckFailure(result);
    return failure === undefined ? Effect.void : Effect.die(new Error(failure));
  });

/** One of `values`. */
const pick = <A>(values: ReadonlyArray<A>): Arbitrary.Arbitrary<A> =>
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: values.length - 1 })),
  ).pipe(Arbitrary.map((i) => values[i]!));

/** Characters that quoting, escaping and the drivers' encoders treat specially. */
const tricky = [
  "'",
  '"',
  "\\",
  "{",
  "}",
  ",",
  " ",
  "\n",
  "\t",
  "$1",
  "?",
  "--",
  "/*",
  "NULL",
  "é",
  "😀",
  "\uD800",
  "\u0001",
  "\u2028",
];

/** Strings mixing the tricky characters with generated text; no NUL, which SQL text refuses. */
const text = Arbitrary.all([
  Arbitrary.array(pick(tricky), { maxLength: 6 }),
  Arbitrary.schema(Schema.String),
]).pipe(
  Arbitrary.map(([parts, rest]) => parts.join("") + rest),
  Arbitrary.filter((s) => !s.includes("\u0000")),
);

const numbers = Arbitrary.all([
  Arbitrary.schema(Schema.Number),
  pick([
    -0,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_VALUE,
    Number.MAX_VALUE,
    Infinity,
    -Infinity,
    1e21,
    1e-7,
  ]),
  Arbitrary.schema(Schema.Boolean),
]).pipe(Arbitrary.map(([generated, edge, pick]) => (pick ? edge : generated)));

const int64 = Arbitrary.schema(Schema.BigInt).pipe(
  Arbitrary.filter((n) => n >= -(2n ** 63n) && n < 2n ** 63n),
);

const bytes = Arbitrary.array(
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))),
  {
    maxLength: 16,
  },
).pipe(Arbitrary.map((b) => Uint8Array.from(b)));

/** JSON with the values JSON can't tell apart (bigint, bytes, non-finite, -0) kept distinct. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) =>
    typeof v === "bigint"
      ? `${v}n`
      : v instanceof Uint8Array
        ? Array.from(v)
        : typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0))
          ? String(Object.is(v, -0) ? "-0" : v)
          : v,
  );

export const properties = (h: Harness) => {
  const d = h.dialect;
  const isPostgres = d.name === "postgres";

  /**
   * `literal(value)` reads back as the bound value does. Both are cast to
   * `cast` (Postgres) or `sqliteCast`: node:sqlite binds every number as a
   * REAL, where an integral literal is an INTEGER.
   */
  const literalIsBind = (value: unknown, cast: string, sqliteCast?: string) =>
    Effect.gen(function* () {
      const read = (expr: string, params: ReadonlyArray<unknown>) =>
        rawQuery<{ v: unknown }>(
          isPostgres
            ? `SELECT (${expr})::${cast} AS v`
            : sqliteCast === undefined
              ? `SELECT ${expr} AS v`
              : `SELECT CAST(${expr} AS ${sqliteCast}) AS v`,
          params,
        );
      const [lit] = yield* read(d.literal(value), []);
      const [bound] = yield* read(isPostgres ? "$1" : "?", [d.bind ? d.bind(value) : value]);
      return canonical(lit!.v) === canonical(bound!.v);
    });

  describe("properties: literals read back as bound values", () => {
    test(h, "strings", () => check(text, (s) => literalIsBind(s, "text")));

    test(h, "numbers, non-finite and -0 included", () =>
      check(
        // SQLite has no NaN literal, and refuses one.
        isPostgres ? numbers : numbers.pipe(Arbitrary.filter((n) => !Number.isNaN(n))),
        (n) => literalIsBind(n, "float8", "REAL"),
      ),
    );

    test(h, "64-bit integers", () =>
      check(
        // Without safe integers, SQLite can't return an integer past 2^53 at all.
        isPostgres || h.safeIntegers === true
          ? int64
          : int64.pipe(
              Arbitrary.filter(
                (n) =>
                  n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= -BigInt(Number.MAX_SAFE_INTEGER),
              ),
            ),
        (n) => literalIsBind(n, "int8", "INTEGER"),
      ),
    );

    test(h, "bytes", () => check(bytes, (b) => literalIsBind(b, "bytea")));

    if (isPostgres) {
      test(h, "text arrays", () =>
        check(Arbitrary.array(text, { maxLength: 4 }), (a) => literalIsBind(a, "text[]")),
      );
    }
  });

  const c = h.columns;
  const docs = Table.make("prop_docs", {
    id: c.integer().autoIncrement(),
    doc: c.json(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number))),
  });
  const app = Database.make("properties", { docs });

  // Postgres refuses a document whose key holds a lone surrogate, so keys are well formed.
  const key = text.pipe(Arbitrary.filter((s) => !/\p{Cs}/u.test(s)));

  describe("properties: JSON paths", () => {
    test(h, "a path read returns the value at that path, or is refused", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* check(Arbitrary.all([key, key, Arbitrary.schema(Schema.Int)]), ([outer, inner, n]) =>
          Effect.gen(function* () {
            const doc = { [outer]: { [inner]: n, [`${inner}x`]: n + 1 }, [`${outer}x`]: {} };
            const [row] = yield* db.insert(docs).values({ doc }).returning({ id: docs.id });
            const exit = yield* Effect.exit(
              Effect.suspend(() =>
                db
                  .select({ v: Json.get(docs.doc, outer, inner) })
                  .from(docs)
                  .where(eq(docs.id, row!.id))
                  .one(),
              ),
            );
            if (Exit.isSuccess(exit)) return exit.value.v === n;
            // SQLite's path syntax has no escape for a double quote.
            return !isPostgres && (outer.includes('"') || inner.includes('"'));
          }),
        );
      }),
    );
  });
};
