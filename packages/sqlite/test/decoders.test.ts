import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { eq, Table } from "@thomasfosterau/effect-orm";
import { BatchStepId } from "@thomasfosterau/effect-orm/Connection";
import { posts, users } from "./schema.ts";
import { run } from "./setup.ts";

/** The function a query decodes its rows with. */
const decoderOf = (query: {
  readonly [BatchStepId]: () => Effect.Effect<{ readonly decode: unknown }>;
}) => Effect.runSync(query[BatchStepId]()).decode;

describe("row decoders", () => {
  it.effect("a query built again for each run reuses its decoder", () =>
    run((db) =>
      Effect.sync(() => {
        const byId = (id: number) => db.select().from(users).where(eq(users.id, id));
        expect(decoderOf(byId(1))).toBe(decoderOf(byId(2)));

        const named = (id: number) =>
          db
            .select({ id: users.id, author: { name: users.name } })
            .from(users)
            .where(eq(users.id, id));
        expect(decoderOf(named(1))).toBe(decoderOf(named(2)));

        const joined = () => db.select().from(posts).leftJoin(users, eq(posts.authorId, users.id));
        expect(decoderOf(joined())).toBe(decoderOf(joined()));

        expect(decoderOf(db.insert(users).values({ name: "A", email: "a" }).returning())).toBe(
          decoderOf(db.insert(users).values({ name: "B", email: "b" }).returning()),
        );
        expect(Table.selectSchema(users)).toBe(Table.selectSchema(users));
      }),
    ),
  );

  it.effect("a different selection, or outer join, gets its own decoder", () =>
    run((db) =>
      Effect.sync(() => {
        const inner = db.select().from(posts).innerJoin(users, eq(posts.authorId, users.id));
        const outer = db.select().from(posts).leftJoin(users, eq(posts.authorId, users.id));
        expect(decoderOf(inner)).not.toBe(decoderOf(outer));
        expect(decoderOf(db.select({ a: users.id }).from(users))).not.toBe(
          decoderOf(db.select({ b: users.id }).from(users)),
        );
      }),
    ),
  );

  it.effect("reads a selection as it is when the query runs", () =>
    run((db) =>
      Effect.gen(function* () {
        yield* db.insert(users).values({ name: "Ada", email: "ada@example.com" });
        const selection: Record<string, typeof users.id> = { id: users.id };
        expect(yield* db.select(selection).from(users)).toEqual([{ id: 1 }]);
        selection["first"] = users.id;
        expect(yield* db.select(selection).from(users)).toEqual([{ id: 1, first: 1 }]);
      }),
    ),
  );
});
