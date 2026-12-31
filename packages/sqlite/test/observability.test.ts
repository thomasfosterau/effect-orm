import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { eq, Observability } from "@thomasfosterau/effect-orm";
import { users } from "./schema.ts";
import { run } from "./setup.ts";

const selects = Metric.withAttributes(Observability.queries, {
  "db.operation.name": "SELECT",
  "db.collection.name": "users",
  "db.system.name": "sqlite",
  "db.namespace": "app",
  outcome: "success",
});

describe("observability", () => {
  it.effect("onQuery sees every statement in its scope, failures included", () =>
    run((db) =>
      Effect.gen(function* () {
        const events = yield* Ref.make<ReadonlyArray<Observability.QueryEvent>>([]);
        const record = Observability.onQuery((queryEvent) =>
          Ref.update(events, (all) => [...all, queryEvent]),
        );
        yield* Effect.gen(function* () {
          yield* db.insert(users).values({ name: "Ada", email: "a@x.io" });
          yield* db.select().from(users).where(eq(users.name, "Ada"));
          // A unique violation: reported, with the error's tag.
          yield* Effect.ignore(db.insert(users).values({ name: "Ada", email: "a@x.io" }));
        }).pipe(record);
        // Outside the hook's scope.
        yield* db.select().from(users);

        const seen = yield* Ref.get(events);
        expect(
          seen.map((queryEvent) => [
            queryEvent.operation,
            queryEvent.access,
            queryEvent.database,
            queryEvent.failure,
          ]),
        ).toEqual([
          ["INSERT", "write", Option.some("app"), Option.none()],
          ["SELECT", "read", Option.some("app"), Option.none()],
          ["INSERT", "write", Option.some("app"), Option.some("SqlError")],
        ]);
        expect(Array.getUnsafe(seen, 1).sql).toMatch(/^SELECT .* WHERE "users"."name" = \?$/);
        expect(Array.getUnsafe(seen, 1).system).toBe("sqlite");
        expect(Array.getUnsafe(seen, 1).collection).toEqual(Option.some("users"));
      }),
    ),
  );

  it.effect("nested hooks all run, outermost first", () =>
    run((db) =>
      Effect.gen(function* () {
        const order = yield* Ref.make<ReadonlyArray<string>>([]);
        const push = (name: string) =>
          Observability.onQuery(() => Ref.update(order, (all) => [...all, name]));
        yield* db.select().from(users).pipe(push("inner"), push("outer"));
        expect(yield* Ref.get(order)).toEqual(["outer", "inner"]);
      }),
    ),
  );

  it.effect("counts statements in the queries metric", () =>
    run((db) =>
      Effect.gen(function* () {
        const before = (yield* Metric.value(selects)).count;
        yield* db.select().from(users);
        yield* db.select().from(users);
        expect((yield* Metric.value(selects)).count).toBe(before + 2);
      }),
    ),
  );
});
