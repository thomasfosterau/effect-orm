/**
 * Streaming selects: `.stream()` yields the same rows as running the query,
 * decoded one by one. Postgres streams one statement through the driver;
 * SQLite drivers cannot, so there the stream reads keyset pages, or the
 * whole result when the query has no order to seek by.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { describe, expect } from "vite-plus/test";
import { asc, desc, eq, gt, sql } from "@thomasfosterau/effect-orm";
import { failure, type Harness } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Array from "effect/Array";
import * as Order from "effect/Order";

/** Run `effect`, counting the select statements it sends. */
const countingSelects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const inner = yield* Effect.tracer;
    let selects = 0;
    const span: Tracer.Tracer["span"] = (options) => {
      if (options.name.startsWith("SELECT")) selects++;
      return inner.span(options);
    };
    const tracer = Tracer.make(
      inner.context ? { span, context: inner.context.bind(inner) } : { span },
    );
    const result = yield* Effect.withTracer(effect, tracer);

    return { result, selects };
  });

const collect = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Effect.map(Stream.runCollect(stream), (rows) => globalThis.Array.from(rows));

export const streaming = (h: Harness) => {
  const { test, seeded } = fixture(h);
  const native = h.dialect.name === "postgres";

  describe("streaming selects", () => {
    seeded("streams the same decoded rows as the query", (db, state) =>
      Effect.gen(function* () {
        const query = db.select().from(state.users).orderBy(asc(state.users.id));
        const all = yield* query;
        const { result, selects } = yield* countingSelects(collect(query.stream({ pageSize: 3 })));
        expect(result).toEqual(all);
        expect(Array.getUnsafe(result, 0).createdAt).toBeDefined();
        // SQLite: a full page of 3, then a short page of 1 ends the stream.
        expect(selects).toBe(native ? 1 : 2);
      }),
    );

    seeded("pages without an ORDER BY follow the primary key", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* collect(
          db
            .select({ id: state.posts.id, title: state.posts.title })
            .from(state.posts)
            .stream({ pageSize: 2 }),
        );
        expect(
          Array.sort(
            rows.map((row) => row.id),
            Order.Number,
          ),
        ).toEqual([1, 2, 3, 4, 5]);
      }),
    );

    seeded("keeps a descending order over a non-null column, with ties", (db, state) =>
      Effect.gen(function* () {
        yield* db
          .update(state.posts)
          .set({ views: 10 })
          .where(eq(state.posts.title, "Hello world"));
        const query = db
          .select({ title: state.posts.title, views: state.posts.views })
          .from(state.posts)
          .orderBy(desc(state.posts.views), desc(state.posts.id));
        const all = yield* query;
        const pages = yield* Effect.forEach(
          [1, 2, 4, 10],
          (pageSize) => collect(query.stream({ pageSize })),
          { concurrency: 1 },
        );
        expect(pages).toEqual([all, all, all, all]);
      }),
    );

    seeded("honours where, limit and offset", (db, state) =>
      Effect.gen(function* () {
        const query = db
          .select({ id: state.posts.id })
          .from(state.posts)
          .where(gt(state.posts.views, -1))
          .orderBy(asc(state.posts.id))
          .limit(3)
          .offset(1);
        const rows = yield* collect(query.stream({ pageSize: 2 }));
        expect(rows).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);
        expect(yield* collect(query.limit(0).stream())).toEqual([]);
      }),
    );

    seeded("streams joins and orders it cannot seek by", (db, state) =>
      Effect.gen(function* () {
        const joined = db
          .select({ title: state.posts.title, author: state.users.name })
          .from(state.posts)
          .innerJoin(state.users, eq(state.users.id, state.posts.authorId))
          .orderBy(asc(state.posts.title));
        expect(yield* collect(joined.stream({ pageSize: 2 }))).toEqual(yield* joined);

        // rating is nullable: no keyset, but still every row in order.
        const byRating = db
          .select({ id: state.posts.id, rating: state.posts.rating })
          .from(state.posts)
          .orderBy(asc(state.posts.rating), asc(state.posts.id));
        expect(yield* collect(byRating.stream({ pageSize: 2 }))).toEqual(yield* byRating);
      }),
    );

    test("streams a large table and stops early when taken from", (db, state) =>
      Effect.gen(function* () {
        const count = 2500;
        yield* Effect.forEach(
          Array.range(0, count / 500 - 1),
          (position) =>
            db.insert(state.samples).values(
              Array.makeBy(500, (innerIndex) => ({
                int: position * 500 + innerIndex,
                text: `row ${position * 500 + innerIndex}`,
              })),
            ),
          { concurrency: 1, discard: true },
        );
        const query = db
          .select({ int: state.samples.int })
          .from(state.samples)
          .orderBy(asc(state.samples.id));
        const total = yield* Stream.runCount(query.stream());
        expect(total).toBe(count);
        const { result, selects } = yield* countingSelects(
          collect(query.stream({ pageSize: 100 }).pipe(Stream.take(150))),
        );
        expect(yield* Effect.fromOption(Option.all(result.map((value) => value.int)))).toEqual(
          globalThis.Array.from({ length: 150 }, (_, index) => index),
        );
        expect(selects).toBe(native ? 1 : 2);
      }));

    seeded("a database error is a SqlError, not a defect", (db, state) =>
      Effect.gen(function* () {
        const bad = db
          .select({ x: sql`no_such_column`.as(Schema.Finite) })
          .from(state.users)
          .stream();
        const err = yield* failure(Stream.runCollect(bad));
        expect(err._tag).toBe("SqlError");
      }),
    );

    seeded("streams inside a transaction see its writes", (db, state, people) =>
      Effect.gen(function* () {
        const titles = yield* db.transaction(
          Effect.gen(function* () {
            yield* db.insert(state.posts).values({ authorId: people.dee.id, title: "Draft" });
            return yield* collect(
              db
                .select({ title: state.posts.title })
                .from(state.posts)
                .where(eq(state.posts.authorId, people.dee.id))
                .stream(),
            );
          }),
        );
        expect(titles).toEqual([{ title: "Draft" }]);
      }),
    );
  });
};
