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
    seeded("case, length, trim", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({
            lower: lower(s.users.name),
            upper: upper(s.users.bio),
            len: length(s.users.name),
            trimmed: trim(concat(s.users.name, "  ")),
            stripped: trim(s.users.email, "@ac.lempox"),
            l: ltrim(s.users.name, "A"),
            r: rtrim(s.users.name, "a"),
          })
          .from(s.users)
          .orderBy(s.users.id);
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

    seeded("substr, left, right, replace, position, concat", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            sub: substr(s.posts.title, 3),
            sub2: substr(s.posts.title, 1, 5),
            left: left(s.posts.title, 3),
            right: right(s.posts.title, 3),
            right0: right(s.posts.title, 0),
            rightAll: right(s.posts.title, 50),
            replaced: replace(s.posts.title, "o", "0"),
            pos: position(s.posts.title, "world"),
            missing: position(s.posts.title, "zzz"),
            joined: concat(s.posts.title, ": ", s.posts.status),
          })
          .from(s.posts)
          .where(eq(s.posts.title, "Hello world"))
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
          .select({ joined: concat(s.users.name, s.users.bio) })
          .from(s.users)
          .orderBy(s.users.id);
        expect(nulls.map((r) => Option.getOrNull(r.joined))).toEqual([
          "AdaMathematician",
          null,
          "Cyhi",
          null,
        ]);
      }),
    );

    seeded("functions in where and order by", (db, s) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(lte(length(s.users.name), 2))
          .orderBy(lower(s.users.name));
        expect(rows).toEqual([{ name: "Cy" }]);
      }),
    );

    seeded("numbers", (db, s) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({
            abs: abs(mod(s.posts.views, -7)),
            round: round(s.posts.rating),
            round1: round(sqrt(s.posts.views), 1),
            ceil: ceil(s.posts.rating),
            floor: floor(s.posts.rating),
            trunc: trunc(s.posts.rating),
            sign: sign(s.posts.views),
            power: power(s.posts.views, 2),
            mod: mod(s.posts.rating, 2),
            exp: exp(ln(s.posts.views)),
            log: log10(s.posts.views),
          })
          .from(s.posts)
          .where(eq(s.posts.title, "Effect"))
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
          .select({ round: round(s.posts.rating, 1) })
          .from(s.posts)
          .where(eq(s.posts.title, "Drizzle"))
          .one();
        expect(nulls).toEqual({ round: Option.none() });
      }),
    );

    seeded("now compares with timestamp columns", (db, s) =>
      Effect.gen(function* () {
        const before = DateTime.nowUnsafe();
        const row = yield* db.select({ now: now() }).from(s.users).limit(1).one();
        expect(DateTime.toEpochMillis(row.now)).toBeGreaterThanOrEqual(
          DateTime.toEpochMillis(before) - 60_000,
        );
        const old = yield* db
          .select({ name: s.users.name })
          .from(s.users)
          .where(gt(now(), s.users.createdAt));
        expect(old.length).toBeLessThanOrEqual(4);
      }),
    );
  });
};
