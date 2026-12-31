/**
 * Batched lookups (Resolver, on effect/sql's SqlResolver): concurrent
 * lookups share one query binding their keys as one parameter, missing keys, one-to-many groups,
 * batch size, transactions and replica routing.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";
import { assert, describe, expect } from "vite-plus/test";
import { Client, desc, Resolver, Table } from "@thomasfosterau/effect-orm";
import { type Harness, register } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

/** Run `effect`, counting the SELECT statements it sends. */
const countingSelects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = yield* Effect.tracer;
    let selects = 0;
    const tracer = Tracer.make({
      span(options) {
        if (/^SELECT\b/.test(options.name)) selects++;
        return base.span(options);
      },
      context: base.context,
    });
    const result = yield* Effect.withTracer(effect, tracer);

    return { result, selects };
  });

/**
 * Run `effect`, recording the bound parameters of each statement the driver
 * sends (counted from its `db.query.text`).
 */
export const parametersPerStatement = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = yield* Effect.tracer;
    const spans: globalThis.Array<Tracer.Span> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = base.span(options);
        spans.push(span);
        return span;
      },
      context: base.context,
    });
    const result = yield* Effect.withTracer(effect, tracer);

    const statements = spans.flatMap((span) => {
      const text = span.attributes.get("db.query.text");
      return Predicate.isString(text) ? [text] : [];
    });
    return {
      result,
      statements,
      parameters: statements.map((text) => text.match(/\?|\$\d+/g)?.length ?? 0),
    };
  });

export const resolver = (h: Harness) => {
  const { test, seeded, ...rest } = fixture(h);

  describe("resolver", () => {
    seeded("findById: concurrent lookups share one query", (db, defs, { ada, bob, cy }) =>
      Effect.gen(function* () {
        const userById = Resolver.findById(db, defs.users);
        const { result, selects } = yield* countingSelects(
          Effect.forEach([cy.id, ada.id, bob.id], (id) => userById.execute(id), {
            concurrency: "unbounded",
          }),
        );
        expect(result.map((input) => input.name)).toEqual(["Cy", "Ada", "Bob"]);
        expect(result[1]).toEqual(ada);
        expect(selects).toBe(1);
      }),
    );

    seeded(
      "findById: a repeated id is fetched once and answers every caller",
      (db, defs, { ada }) =>
        Effect.gen(function* () {
          const userById = Resolver.findById(db, defs.users);
          const { result, selects } = yield* countingSelects(
            Effect.forEach([ada.id, ada.id, ada.id], (id) => userById.execute(id), {
              concurrency: "unbounded",
            }),
          );
          expect(result.map((input) => input.name)).toEqual(["Ada", "Ada", "Ada"]);
          expect(selects).toBe(1);
        }),
    );

    seeded(
      "findById: a missing id fails with NoSuchElementError, others succeed",
      (db, defs, { ada }) =>
        Effect.gen(function* () {
          const userById = Resolver.findById(db, defs.users);
          const [found, missing] = yield* Effect.all(
            [userById.execute(ada.id), Effect.flip(userById.execute(999))],
            { concurrency: "unbounded" },
          );
          expect(found.name).toBe("Ada");
          expect(missing._tag).toBe("NoSuchElementError");
          const options = yield* Effect.all(
            [userById.executeOption(ada.id), userById.executeOption(999)],
            { concurrency: "unbounded" },
          );
          expect(options).toEqual([Option.some(ada), Option.none()]);
        }),
    );

    seeded("findById: sequential lookups each run their own query", (db, defs, { ada, bob }) =>
      Effect.gen(function* () {
        const userById = Resolver.findById(db, defs.users);
        const { selects } = yield* countingSelects(
          Effect.forEach([ada.id, bob.id], userById.execute, { concurrency: 1 }),
        );
        expect(selects).toBe(2);
      }),
    );

    seeded("batchSize splits a large batch over several queries", (db, defs, people) =>
      Effect.gen(function* () {
        const userById = Resolver.findById(db, defs.users, { batchSize: 2 });
        const ids = Record.values(people).map((value) => value.id);
        const { result, selects } = yield* countingSelects(
          Effect.forEach(ids, userById.execute, { concurrency: "unbounded" }),
        );
        expect(result.map((input) => input.name)).toEqual(["Ada", "Bob", "Cy", "Dee"]);
        expect(selects).toBe(2);
      }),
    );

    seeded("findById: a batch of any size binds its keys as one parameter", (db, defs, { ada }) =>
      Effect.gen(function* () {
        const userById = Resolver.findById(db, defs.users);
        const ids = Array.range(1, 150);
        const many = yield* parametersPerStatement(
          Effect.forEach(ids, userById.executeOption, { concurrency: "unbounded" }),
        );
        expect(many.parameters).toEqual([1]);
        expect(many.result[0]).toEqual(Option.some(ada));
        expect(many.result.filter(Option.isSome)).toHaveLength(4);
        const two = yield* parametersPerStatement(
          Effect.forEach([1, 2], userById.executeOption, { concurrency: "unbounded" }),
        );
        // The same statement text whatever the batch size.
        expect(two.statements).toEqual(many.statements);
      }),
    );

    seeded("grouped: keys bound one by one stay within 100 parameters per statement", (db, defs) =>
      Effect.gen(function* () {
        // Fractional numbers are listed in IN (...), not bound as one parameter.
        const byRating = Resolver.grouped(db, defs.posts, defs.posts.rating);
        const ratings = [4.5, ...Array.range(1, 149).map((index) => index + 0.25)];
        const { result, parameters } = yield* parametersPerStatement(
          Effect.forEach(ratings, byRating.execute, { concurrency: "unbounded" }),
        );
        expect(parameters).toEqual([100, 50]);
        expect(Array.getUnsafe(result, 0).map((part) => part.title)).toEqual(["Effect"]);
        expect(result.slice(1).every((posts) => Array.isReadonlyArrayEmpty(posts))).toBe(true);
      }),
    );

    seeded("findBy looks rows up by a unique column", (db, defs) =>
      Effect.gen(function* () {
        const userByEmail = Resolver.findBy(db, defs.users, defs.users.email);
        const { result, selects } = yield* countingSelects(
          Effect.all(
            [
              userByEmail.execute("bob@example.com"),
              userByEmail.executeOption("nobody@example.com"),
            ],
            { concurrency: "unbounded" },
          ),
        );
        expect(result[0].name).toBe("Bob");
        expect(Option.isNone(result[1])).toBe(true);
        expect(selects).toBe(1);
      }),
    );

    seeded("grouped returns every row per key, and [] for a key with none", (db, defs, people) =>
      Effect.gen(function* () {
        const postsByAuthor = Resolver.grouped(db, defs.posts, defs.posts.authorId, {
          orderBy: [desc(defs.posts.id)],
        });
        const { ada, bob, dee } = people;
        const { result, selects } = yield* countingSelects(
          Effect.forEach([ada.id, bob.id, dee.id], (id) => postsByAuthor.execute(id), {
            concurrency: "unbounded",
          }),
        );
        expect(result.map((posts) => posts.map((post) => post.title))).toEqual([
          ["SQL", "Drizzle", "Effect"],
          ["Hello world"],
          [],
        ]);
        expect(selects).toBe(1);
      }),
    );

    seeded("grouped over a nullable column", (db, defs, { bob, cy }) =>
      Effect.gen(function* () {
        const reviewedBy = Resolver.grouped(db, defs.posts, defs.posts.reviewerId);
        const [byBob, byCy] = yield* Effect.all(
          [reviewedBy.execute(bob.id), reviewedBy.execute(cy.id)],
          { concurrency: "unbounded" },
        );
        expect(byBob.map((part) => part.title)).toEqual(["Drizzle"]);
        expect(byCy).toEqual([]);
      }),
    );

    seeded("lookups in a transaction see its writes and are rolled back with it", (db, defs) =>
      Effect.gen(function* () {
        const userById = Resolver.findById(db, defs.users);
        let seen: ReadonlyArray<string> = [];
        let eveId = 0;
        yield* db
          .transaction(
            Effect.gen(function* () {
              const [eve] = yield* db
                .insert(defs.users)
                .values({ name: "Eve", email: "eve@example.com" })
                .returning({ id: defs.users.id });
              assert.isDefined(eve);
              eveId = eve.id;
              const found = yield* Effect.all([userById.execute(eveId), userById.execute(1)], {
                concurrency: "unbounded",
              });
              seen = found.map((input) => input.name);
              return yield* Effect.fail("rollback" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(seen).toEqual(["Eve", "Ada"]);
        expect(Option.isNone(yield* userById.executeOption(eveId))).toBe(true);
      }),
    );

    test("a table without a single primary key cannot use findById", (db, defs) =>
      Effect.sync(() => {
        const tags = Table.make("tags", { name: h.columns.text() });
        const noKey: [Resolver.PrimaryKey<typeof tags>] extends [never] ? true : false = true;
        expect(noKey).toBe(true);
        // @ts-expect-error tags has no single primary key: findById checks at run time too.
        expect(() => Resolver.findById(db, tags)).toThrow(/exactly one primary key/);
        const userById = Resolver.findById(db, defs.users);
        // @ts-expect-error ids of users are numbers
        expect(() => userById.execute("1")).not.toThrow();
        // @ts-expect-error tags is not part of this client's database
        expect(() => Resolver.findById(db, tags)).toThrow(/primary key/);
        // @ts-expect-error posts.title is not a column of users
        expect(() => Resolver.findBy(db, defs.users, defs.posts.title)).toThrow(/not a column/);
      }));
  });

  // Replica routing needs two databases, so these open their own.
  const open = Effect.fn("open")(function* () {
    const sql = yield* h.connect;
    yield* h.migrator.apply(rest.app).pipe(Effect.provideService(SqlClient.SqlClient, sql));

    return sql;
  });

  register(h, "resolver: reads go to the replica, except under Client.primary", () =>
    Effect.gen(function* () {
      // Two separate databases stand in for a primary and a lagging replica.
      const primary = yield* open();
      const replica = yield* open();
      const db = yield* Client.make(
        Client.connect(rest.app, {
          primary: Effect.succeed(primary),
          replicas: [Effect.succeed(replica)],
        }),
      );
      yield* db.insert(rest.users).values({ name: "Ada", email: "a@x" });
      const userById = Resolver.findById(db, rest.users);
      expect(Option.isNone(yield* userById.executeOption(1))).toBe(true);
      // Batched together, but a primary read is not answered from the replica.
      const [fromReplica, fromPrimary] = yield* Effect.all(
        [userById.executeOption(1), Client.primary(userById.executeOption(1))],
        { concurrency: "unbounded" },
      );
      expect(Option.isNone(fromReplica)).toBe(true);
      expect(Option.map(fromPrimary, (input) => input.name)).toEqual(Option.some("Ada"));
      const inTx = yield* db.transaction(userById.execute(1));
      expect(inTx.name).toBe("Ada");
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
};
