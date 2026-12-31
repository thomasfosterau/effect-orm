import * as Option from "effect/Option";
/**
 * The portable SQL functions: strings, numbers and `now`.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  abs,
  ceil,
  concat,
  eq,
  exp,
  floor,
  gt,
  left,
  length,
  ln,
  log10,
  lower,
  lte,
  ltrim,
  mod,
  now,
  position,
  power,
  replace,
  right,
  round,
  rtrim,
  sign,
  sqrt,
  substr,
  trim,
  trunc,
  upper,
} from "@thomasfosterau/effect-orm";
import type { Harness } from "../harness.ts";
import { fixture } from "../schema.ts";

export const functions = (h: Harness) => {
  const { seeded } = fixture(h);

  describe("functions", () => {
    seeded("case, length, trim", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            lower: lower(state.users.name),
            upper: upper(state.users.bio),
            len: length(state.users.name),
            trimmed: trim(concat(state.users.name, "  ")),
            stripped: trim(state.users.email, "@ac.lempox"),
            l: ltrim(state.users.name, "A"),
            r: rtrim(state.users.name, "a"),
          })
          .from(state.users)
          .orderBy(state.users.id);
        expect(rows).toEqual([
          {
            lower: "ada",
            upper: Option.some("MATHEMATICIAN"),
            len: 3,
            trimmed: "Ada",
            stripped: "d",
            l: "da",
            r: "Ad",
          },
          {
            lower: "bob",
            upper: Option.none(),
            len: 3,
            trimmed: "Bob",
            stripped: "bob",
            l: "Bob",
            r: "Bob",
          },
          {
            lower: "cy",
            upper: Option.some("HI"),
            len: 2,
            trimmed: "Cy",
            stripped: "y",
            l: "Cy",
            r: "Cy",
          },
          {
            lower: "dee",
            upper: Option.none(),
            len: 3,
            trimmed: "Dee",
            stripped: "d",
            l: "Dee",
            r: "Dee",
          },
        ]);
      }),
    );

    seeded("substr, left, right, replace, position, concat", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sub: substr(state.posts.title, 3),
            sub2: substr(state.posts.title, 1, 5),
            left: left(state.posts.title, 3),
            right: right(state.posts.title, 3),
            right0: right(state.posts.title, 0),
            rightAll: right(state.posts.title, 50),
            replaced: replace(state.posts.title, "o", "0"),
            pos: position(state.posts.title, "world"),
            missing: position(state.posts.title, "zzz"),
            joined: concat(state.posts.title, ": ", state.posts.status),
          })
          .from(state.posts)
          .where(eq(state.posts.title, "Hello world"))
          .one();
        expect(row).toEqual({
          sub: "llo world",
          sub2: "Hello",
          left: "Hel",
          right: "rld",
          right0: "",
          rightAll: "Hello world",
          replaced: "Hell0 w0rld",
          pos: 7,
          missing: 0,
          joined: "Hello world: published",
        });
        const nulls = yield* db
          .select({ joined: concat(state.users.name, state.users.bio) })
          .from(state.users)
          .orderBy(state.users.id);
        expect(nulls.map((result) => Option.getOrNull(result.joined))).toEqual([
          "AdaMathematician",
          null,
          "Cyhi",
          null,
        ]);
      }),
    );

    seeded("functions in where and order by", (db, state) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(lte(length(state.users.name), 2))
          .orderBy(lower(state.users.name));
        expect(rows).toEqual([{ name: "Cy" }]);
      }),
    );

    seeded("numbers", (db, state) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            abs: abs(mod(state.posts.views, -7)),
            round: round(state.posts.rating),
            round1: round(sqrt(state.posts.views), 1),
            ceil: ceil(state.posts.rating),
            floor: floor(state.posts.rating),
            trunc: trunc(state.posts.rating),
            sign: sign(state.posts.views),
            power: power(state.posts.views, 2),
            mod: mod(state.posts.rating, 2),
            exp: exp(ln(state.posts.views)),
            log: log10(state.posts.views),
          })
          .from(state.posts)
          .where(eq(state.posts.title, "Effect"))
          .one();
        expect(row).toEqual({
          abs: 2,
          round: Option.some(5),
          round1: 10,
          ceil: Option.some(5),
          floor: Option.some(4),
          trunc: Option.some(4),
          sign: 1,
          power: 10000,
          mod: Option.some(0.5),
          exp: expect.closeTo(100, 6),
          log: 2,
        });
        const nulls = yield* db
          .select({ round: round(state.posts.rating, 1) })
          .from(state.posts)
          .where(eq(state.posts.title, "Drizzle"))
          .one();
        expect(nulls).toEqual({ round: Option.none() });
      }),
    );

    seeded("now compares with timestamp columns", (db, state) =>
      Effect.gen(function* () {
        const before = DateTime.nowUnsafe();
        const row = yield* db.select({ now: now() }).from(state.users).limit(1).one();
        expect(DateTime.toEpochMillis(row.now)).toBeGreaterThanOrEqual(
          DateTime.toEpochMillis(before) - 60_000,
        );
        const old = yield* db
          .select({ name: state.users.name })
          .from(state.users)
          .where(gt(now(), state.users.createdAt));
        expect(old.length).toBeLessThanOrEqual(4);
      }),
    );
  });
};
