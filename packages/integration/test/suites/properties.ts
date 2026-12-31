/**
 * Property tests for the code that writes values and names into SQL text,
 * with the database as the oracle. Each runs a fixed seed, so a failure
 * replays.
 */
import * as Match from "effect/Match";
import type { UnknownFields } from "@thomasfosterau/effect-orm/internal/row";
import * as Record from "effect/Record";
import { jsonText } from "@thomasfosterau/effect-orm/internal/json";
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";
import { Client, Database, Json, Snapshot, Table, eq } from "@thomasfosterau/effect-orm";
import { ExpectationError, type Harness, rawQuery, setup, test } from "../harness.ts";

const runs = 100;

/** Fail the test with the shrunk counterexample when `property` doesn't hold. */
const check = <A, E, R>(
  arbitrary: Arbitrary.Arbitrary<A>,
  property: (value: A) => Effect.Effect<boolean, E, R>,
) =>
  Effect.flatMap(Arbitrary.checkEffect(arbitrary, property, { runs, seed: 1 }), (result) => {
    const failure = Arbitrary.formatCheckFailure(result);
    return failure === undefined
      ? Effect.void
      : Effect.die(new ExpectationError({ message: failure }));
  });

/** One of `values`. */
const pick = <A>(values: ReadonlyArray<A>): Arbitrary.Arbitrary<A> =>
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: values.length - 1 })),
  ).pipe(Arbitrary.map((index) => Array.getUnsafe(values, index)));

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
  Arbitrary.filter((state) => !state.includes("\u0000")),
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
]).pipe(Arbitrary.map(([generated, edge, useEdge]) => (useEdge ? edge : generated)));

const int64 = Arbitrary.schema(Schema.BigInt).pipe(
  Arbitrary.filter((count) => count >= -(2n ** 63n) && count < 2n ** 63n),
);

const bytes = Arbitrary.array(
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))),
  {
    maxLength: 16,
  },
).pipe(Arbitrary.map((bound) => Uint8Array.from(bound)));

/** JSON with the values JSON can't tell apart (bigint, bytes, non-finite, -0) kept distinct. */
const distinct = (value: unknown): unknown =>
  Match.value(value).pipe(
    Match.when(Match.bigint, (count) => `${count}n`),
    Match.when(Match.instanceOf(Uint8Array), (raw) => globalThis.Array.from(raw)),
    Match.when(
      (node: unknown) =>
        Predicate.isNumber(node) && (!Number.isFinite(node) || Object.is(node, -0)),
      (node) => (Object.is(node, -0) ? "-0" : String(node)),
    ),
    Match.when(Match.instanceOf(Date), (date) => date.toISOString()),
    Match.when(Array.isArray, (xs: ReadonlyArray<unknown>) => xs.map(distinct)),
    Match.when(Predicate.isReadonlyObject, (options: UnknownFields) =>
      Record.map(options, distinct),
    ),
    Match.orElse((item) => item),
  );
const canonical = (value: unknown): string => jsonText(distinct(value));

export const properties = (h: Harness) => {
  const dialect = h.dialect;
  const isPostgres = dialect.name === "postgres";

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
      const lit = Array.getUnsafe(yield* read(dialect.literal(value), []), 0);
      const bound = Array.getUnsafe(
        yield* read(isPostgres ? "$1" : "?", [dialect.bind ? dialect.bind(value) : value]),
        0,
      );

      return canonical(lit.v) === canonical(bound.v);
    });

  describe("properties: literals read back as bound values", () => {
    test(h, "strings", () => check(text, (state) => literalIsBind(state, "text")));

    test(h, "numbers, non-finite and -0 included", () =>
      check(
        // SQLite has no NaN literal, and refuses one.
        isPostgres ? numbers : numbers.pipe(Arbitrary.filter((count) => !Number.isNaN(count))),
        (count) => literalIsBind(count, "float8", "REAL"),
      ),
    );

    test(h, "64-bit integers", () =>
      check(
        // Without safe integers, SQLite can't return an integer past 2^53 at all.
        isPostgres || h.safeIntegers === true
          ? int64
          : int64.pipe(
              Arbitrary.filter(
                (count) =>
                  count <= BigInt(Number.MAX_SAFE_INTEGER) &&
                  count >= -BigInt(Number.MAX_SAFE_INTEGER),
              ),
            ),
        (count) => literalIsBind(count, "int8", "INTEGER"),
      ),
    );

    test(h, "bytes", () => check(bytes, (right) => literalIsBind(right, "bytea")));

    if (isPostgres) {
      test(h, "text arrays", () =>
        check(Arbitrary.array(text, { maxLength: 4 }), (lower) => literalIsBind(lower, "text[]")),
      );
    }
  });

  const columns = h.columns;
  const docs = Table.make("prop_docs", {
    id: columns.integer().autoIncrement(),
    doc: columns.json(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite))),
  });
  const app = Database.make("properties", { docs });

  /** Read the document at `outer.inner` of the row with `id`. */
  const readPath = (db: Client.Client<typeof app>, id: number, outer: string, inner: string) =>
    Effect.exit(
      Effect.suspend(() =>
        db
          .select({ v: Json.get(docs.doc, outer, inner) })
          .from(docs)
          .where(eq(docs.id, id))
          .one(),
      ),
    );

  // Postgres refuses a document whose key holds a lone surrogate, so keys are well formed.
  const key = text.pipe(Arbitrary.filter((state) => !/\p{Cs}/u.test(state)));

  describe("properties: JSON paths", () => {
    test(h, "a path read returns the value at that path, or is refused", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        yield* check(
          Arbitrary.all([key, key, Arbitrary.schema(Schema.Int)]),
          ([outer, inner, count]) =>
            Effect.gen(function* () {
              const doc = {
                [outer]: { [inner]: count, [`${inner}x`]: count + 1 },
                [`${outer}x`]: {},
              };
              const row = Array.getUnsafe(
                yield* db.insert(docs).values({ doc }).returning({ id: docs.id }),
                0,
              );
              const exit = yield* readPath(db, row.id, outer, inner);

              if (Exit.isSuccess(exit)) return Option.contains(exit.value.v, count);
              // SQLite's path syntax has no escape for a double quote.
              return !isPostgres && (outer.includes('"') || inner.includes('"'));
            }),
        );
      }),
    );

    test(h, "a path read with a NUL key returns the value or is refused early", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, app);
        // A key that contains NUL, unlike `text` which filters it out.
        const nulKey = Arbitrary.all([
          Arbitrary.array(pick(tricky), { maxLength: 4 }),
          Arbitrary.schema(Schema.String),
        ]).pipe(
          Arbitrary.map(([parts, rest]) => parts.join("") + rest + "\u0000"),
          Arbitrary.filter((state) => !/\p{Cs}/u.test(state)),
        );
        yield* check(
          Arbitrary.all([nulKey, key, Arbitrary.schema(Schema.Int)]),
          ([outer, inner, count]) =>
            Effect.gen(function* () {
              const doc = {
                [outer]: { [inner]: count, [`${inner}x`]: count + 1 },
                [`${outer}x`]: {},
              };
              const insertExit = yield* Effect.exit(
                Effect.suspend(() => db.insert(docs).values({ doc }).returning({ id: docs.id })),
              );
              if (Exit.isFailure(insertExit)) return true;
              const row = Array.getUnsafe(insertExit.value, 0);
              const exit = yield* readPath(db, row.id, outer, inner);

              if (Exit.isSuccess(exit)) return Option.contains(exit.value.v, count);
              // NUL in the key means the SQL text refuses it at compile time.
              return outer.includes("\u0000") || inner.includes("\u0000");
            }),
        );
      }),
    );
  });

  // An identifier with no NUL (SQL text refuses NUL) and no lone surrogate
  // (the database or driver may mangle it).
  const identifier = text.pipe(Arbitrary.filter((state) => !/\p{Cs}/u.test(state)));

  describe("properties: identifiers round-trip through the catalog", () => {
    test(h, "CREATE TABLE with a quoted name introspects back as exactly that name", () =>
      check(identifier, (name) =>
        Effect.gen(function* () {
          const quoted = dialect.quote(name);
          const create = `CREATE TABLE ${quoted} ("v" integer NOT NULL)`;
          const exit = yield* Effect.exit(
            Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(create)),
          );
          if (Exit.isFailure(exit)) return true;
          const tables =
            dialect.name === "sqlite"
              ? yield* rawQuery<{ name: string }>(
                  `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${dialect.literal(name)}`,
                )
              : yield* rawQuery<{ name: string }>(
                  `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1`,
                  [name],
                );
          yield* Effect.ignore(
            Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`DROP TABLE ${quoted}`)),
          );

          return tables.length === 1 && tables[0]?.name === name;
        }),
      ),
    );
  });

  describe("properties: inlineSql equals parameterised", () => {
    const items = Table.make("prop_items", {
      id: columns.integer().autoIncrement(),
      label: columns.text(),
      qty: columns.integer(),
    });
    const itemsDb = Database.make("properties_inline", { items });

    test(h, "an inlined SELECT returns the same rows as the parameterised one", () =>
      Effect.gen(function* () {
        const db = yield* setup(h, itemsDb);
        yield* db.insert(items).values([
          { label: "alpha", qty: 1 },
          { label: "beta", qty: 2 },
          { label: "gamma", qty: 3 },
        ]);
        yield* check(text, (label) =>
          Effect.gen(function* () {
            const selectQuery = db
              .select({ id: items.id, label: items.label, qty: items.qty })
              .from(items)
              .where(eq(items.label, label));
            const preview = selectQuery.toSQL();
            const paramRows = yield* rawQuery(preview.sql, preview.params);
            // Inline each placeholder as a literal of its bound parameter.
            let index = 0;
            const inlined = preview.sql.replace(isPostgres ? /\$\d+/g : /\?/g, () =>
              dialect.literal(
                dialect.bind ? dialect.bind(preview.params[index++]) : preview.params[index++],
              ),
            );
            const inlineRows = yield* rawQuery(inlined, []);

            return canonical(paramRows) === canonical(inlineRows);
          }),
        );
      }),
    );
  });

  describe("properties: snapshots", () => {
    test(h, "decode(encode(s)) = s for SnapshotFromJson", () =>
      Effect.gen(function* () {
        const snap = Snapshot.fromDatabase(app, dialect);
        const encoded = yield* Schema.encodeEffect(Snapshot.SnapshotFromJson)(snap);
        const decoded = yield* Schema.decodeEffect(Snapshot.SnapshotFromJson)(encoded);

        return canonical(decoded) === canonical(snap);
      }),
    );

    test(h, "diff(s, s) is empty", () =>
      Effect.sync(() => {
        const snap = Snapshot.fromDatabase(app, dialect);
        return Array.isReadonlyArrayEmpty(Snapshot.diff(snap, snap));
      }),
    );
  });
};
