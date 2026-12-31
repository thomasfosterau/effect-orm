/**
 * Query spans: each builder query runs in one span named per the OpenTelemetry
 * database conventions (`SELECT users`), carrying only what effect-orm knows
 * (operation, collection, declared database). The driver's statement span is
 * its child and carries `db.system.name` and `db.query.text`.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import { describe, expect } from "vite-plus/test";
import { Client, eq } from "@thomasfosterau/effect-orm";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";
import * as Record from "effect/Record";

interface Recorded {
  readonly name: string;
  readonly span: Tracer.Span;
}

/** Run `effect`, recording the spans it opens. */
const recording = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = yield* Effect.tracer;
    const spans: globalThis.Array<Recorded> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = base.span(options);
        spans.push({ name: options.name, span });
        return span;
      },
      context: base.context,
    });
    const result = yield* Effect.withTracer(effect, tracer);

    return { result, spans };
  });

const attributes = (span: Tracer.Span) => Record.fromEntries(span.attributes);

/** The query span named `name`, and the driver span below it. */
const querySpan = (spans: ReadonlyArray<Recorded>, name: string) => {
  const found = spans.filter((recorded) => recorded.name === name);
  expect(found.map((recorded) => recorded.name)).toEqual([name]);
  const span = Array.getUnsafe(found, 0).span;
  const children = spans.filter(
    (recorded) => recorded.span.parent._tag === "Some" && recorded.span.parent.value === span,
  );
  expect(children).toHaveLength(1);
  return { span: attributes(span), driver: attributes(Array.getUnsafe(children, 0).span) };
};

export const tracing = (h: Harness) => {
  const { seeded } = fixture(h);
  const system = h.dialect.name === "sqlite" ? "sqlite" : "postgresql";

  describe("tracing", () => {
    seeded("a select is one span named after its operation and table", (db, state) =>
      Effect.gen(function* () {
        const { spans } = yield* recording(
          db.select().from(state.users).where(eq(state.users.name, "Ada")),
        );
        const { span, driver } = querySpan(spans, "SELECT users");
        expect(span).toEqual({
          "db.operation.name": "SELECT",
          "db.collection.name": "users",
          "effect_orm.database": "app",
        });
        // The driver records the system and the statement, with OTel values.
        expect(driver["db.system.name"]).toBe(system);
        expect(driver["db.query.text"]).toContain('FROM "users"');
      }),
    );

    seeded("a join has no single collection", (db, state) =>
      Effect.gen(function* () {
        const { spans } = yield* recording(
          db
            .select({ title: state.posts.title, author: state.users.name })
            .from(state.posts)
            .innerJoin(state.users, eq(state.posts.authorId, state.users.id)),
        );
        const { span } = querySpan(spans, "SELECT");
        expect(span).toEqual({ "db.operation.name": "SELECT", "effect_orm.database": "app" });
      }),
    );

    seeded(
      "writes are named after their operation and table, with or without RETURNING",
      (db, state) =>
        Effect.gen(function* () {
          const { spans } = yield* recording(
            Effect.gen(function* () {
              yield* db.insert(state.users).values({ name: "Eve", email: "eve@example.com" });
              yield* db
                .insert(state.users)
                .values({ name: "Fay", email: "fay@example.com" })
                .returning({ id: state.users.id });
              yield* db.update(state.users).set({ age: 1 }).where(eq(state.users.name, "Eve"));
              yield* db.deleteFrom(state.users).where(eq(state.users.name, "Eve")).returning();
            }),
          );
          const names = spans
            .map((span) => span.name)
            .filter((name) => /^[A-Z]+ users$/.test(name));
          expect(names).toEqual(["INSERT users", "INSERT users", "UPDATE users", "DELETE users"]);
          expect(
            spans.filter((span) => names.includes(span.name)).map(({ span }) => attributes(span)),
          ).toEqual(
            names.map((name) => ({
              "db.operation.name": name.split(" ")[0],
              "db.collection.name": "users",
              "effect_orm.database": "app",
            })),
          );
          const { driver } = querySpan(spans, "UPDATE users");
          expect(driver["db.system.name"]).toBe(system);
        }),
    );

    seeded("SpanNameGenerator renames query spans", (db, state) =>
      Effect.gen(function* () {
        const { spans } = yield* recording(
          db
            .select()
            .from(state.users)
            .pipe(
              Effect.provideService(
                Client.SpanNameGenerator,
                (span) => `orm ${span.database}.${span.collection} ${span.operation}`,
              ),
            ),
        );
        querySpan(spans, "orm app.users SELECT");
      }),
    );
  });
};
