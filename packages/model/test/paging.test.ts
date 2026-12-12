import { PgliteClient } from "@effect/sql-pglite";
import { Client, Database, eq, gt, Table } from "@thomasfosterau/effect-orm";
import { Column, Migrator } from "@thomasfosterau/effect-orm-pg";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  boundedPagination,
  combineFilters,
  pageOf,
  pageWithTotal,
  totalCountColumn,
} from "../src/Paging.ts";

const items = Table.make("items", {
  id: Column.integer().primaryKey(),
  kind: Column.text(),
});

const app = Database.make("app", { items });

describe("totalCountColumn", () => {
  it("carries the unpaged total on every row of a page", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* Migrator.apply(app);
        const db = yield* Client.make(app);
        yield* db
          .insert(items)
          .values([1, 2, 3, 4, 5].map((id) => ({ id, kind: id % 2 === 0 ? "even" : "odd" })));
        const page = (offset: number) =>
          db
            .select({ id: items.id, ...totalCountColumn })
            .from(items)
            .where(eq(items.kind, "odd"))
            .orderBy(items.id)
            .limit(2)
            .offset(offset);
        expect(pageOf(yield* page(0), (row) => row.id)).toEqual({ items: [1, 3], totalCount: 3 });
        expect(pageOf(yield* page(2), (row) => row.id)).toEqual({ items: [5], totalCount: 3 });
        // Past the end there is no row to carry the total.
        expect(pageOf(yield* page(4), (row) => row.id)).toEqual({ items: [], totalCount: 0 });
      }).pipe(Effect.provide(PgliteClient.layer())),
    ));
});

describe("pageWithTotal", () => {
  it("takes built items and the rows' total", () => {
    expect(pageWithTotal(["a"], [{ __totalCount: 7 }])).toEqual({ items: ["a"], totalCount: 7 });
    expect(pageWithTotal([], [])).toEqual({ items: [], totalCount: 0 });
  });
});

describe("combineFilters", () => {
  it("is undefined with no filter, the filter itself with one, and AND with several", () => {
    const odd = eq(items.kind, "odd");
    const big = gt(items.id, 2);
    expect(combineFilters(undefined, undefined)).toBeUndefined();
    expect(combineFilters(undefined, odd)).toBe(odd);
    expect(combineFilters(odd, undefined, big)?.node).toBeDefined();
    expect(combineFilters(odd, big)).not.toBe(odd);
  });
});

describe("boundedPagination", () => {
  const { Input } = boundedPagination({ maxLimit: 50, defaultLimit: 20 });
  const decode = Schema.decodeUnknownExit(Input);

  it("defaults limit and offset", () => {
    expect(decode({})).toStrictEqual(Exit.succeed({ limit: 20, offset: 0 }));
  });

  it("rejects a limit of 0, above the maximum, or fractional, and a negative offset", () => {
    for (const input of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { offset: -1 }])
      expect(Exit.isFailure(decode(input))).toBe(true);
  });
});
