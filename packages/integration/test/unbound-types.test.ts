/**
 * Type-level tests for `Query.unbound`, checked by `vp check` (the runtime
 * body is empty): its statements render and embed, but are not runnable.
 */
import type * as Effect from "effect/Effect";
import { describe, expectTypeOf, it } from "vite-plus/test";
import type { UnboundQuery } from "@thomasfosterau/effect-orm/Query";
import {
  type Client,
  Column,
  Database,
  eq,
  inArray,
  Query,
  Table,
} from "@thomasfosterau/effect-orm";

const users = Table.make("users", {
  id: Column.integer().autoIncrement(),
  name: Column.text(),
});
const posts = Table.make("posts", {
  id: Column.integer().autoIncrement(),
  authorId: Column.integer().named("author_id"),
  title: Column.text(),
});
const app = Database.make("app", users, posts);
declare const db: Client.Client<typeof app>;
const unbound = Query.unbound;

/** What running a query needs: never when it is runnable. */
type Requires<Q> = Q extends Effect.Effect<any, any, infer R> ? R : never;

/** Type assertions only: the bodies are type-checked but never run. */
const check = (_name: string, _body: () => void): void => {};

describe("unbound types", () => {
  it("compiles", () => {});
});

export const unboundTypeTests = () => {
  check("an unbound statement requires UnboundQuery, so it can't be run", () => {
    const select = unbound.select({ id: users.id }).from(users).where(eq(users.id, 1));
    expectTypeOf<Requires<typeof select>>().toEqualTypeOf<UnboundQuery>();
    expectTypeOf<Requires<ReturnType<typeof select.one>>>().toEqualTypeOf<UnboundQuery>();
    const insert = unbound.insert(users).values({ name: "Ada" });
    expectTypeOf<Requires<typeof insert>>().toEqualTypeOf<UnboundQuery>();
    expectTypeOf<Requires<ReturnType<typeof insert.returning>>>().toEqualTypeOf<UnboundQuery>();
    const update = unbound.update(users).set({ name: "Ada" }).where(eq(users.id, 1));
    expectTypeOf<Requires<typeof update>>().toEqualTypeOf<UnboundQuery>();
    const remove = unbound.deleteFrom(users).all();
    expectTypeOf<Requires<typeof remove>>().toEqualTypeOf<UnboundQuery>();
    const union = select.union(db.select({ id: posts.id }).from(posts));
    expectTypeOf<Requires<typeof union>>().toEqualTypeOf<UnboundQuery>();
  });

  check("bound statements stay runnable", () => {
    const select = db.select({ id: users.id }).from(users);
    expectTypeOf<Requires<typeof select>>().toEqualTypeOf<never>();
    const union = select.union(db.select({ id: posts.id }).from(posts));
    expectTypeOf<Requires<typeof union>>().toEqualTypeOf<never>();
    const write = db.insert(users).values({ name: "Ada" }).returning();
    expectTypeOf<Requires<typeof write>>().toEqualTypeOf<never>();
  });

  check("an unbound subquery embeds in a bound query, which stays runnable", () => {
    const authors = unbound.select({ id: posts.authorId }).from(posts);
    const inList = db.select().from(users).where(inArray(users.id, authors));
    expectTypeOf<Requires<typeof inList>>().toEqualTypeOf<never>();
    const recent = unbound.select({ title: posts.title }).from(posts).as("recent");
    const fromDerived = db.select().from(recent);
    expectTypeOf<Requires<typeof fromDerived>>().toEqualTypeOf<never>();
  });
};
