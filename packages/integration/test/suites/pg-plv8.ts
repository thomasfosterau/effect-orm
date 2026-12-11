/**
 * PL/v8 functions from their own files (issue #90), on a real server with
 * PL/v8 installed: bundled on migrate, called from queries, triggers, the
 * Effect runtime's SqlClient, and what PL/v8 passes for each type.
 *
 * Skipped where PL/v8 is not installed, unless REQUIRE_PLV8 is set (the
 * PL/v8 CI job), so it cannot skip there silently.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import { asc, Database } from "@thomasfosterau/effect-orm";
import { Plv8, Trigger } from "@thomasfosterau/effect-orm-pg";
import { type Env, type Harness, rawQuery, setup, test } from "../harness.ts";
import {
  claimSlugSignature,
  nextSlugSignature,
  posts,
  slugifySignature,
  touchSignature,
  typesSignature,
} from "./plv8/schema.ts";

const file = (name: string) => import.meta.resolve(`./plv8/${name}`);

const slugify = Plv8.make(
  "slugify",
  slugifySignature,
  Plv8.file<typeof import("./plv8/slugify.ts")>(file("slugify.ts")),
);
const nextSlug = Plv8.make(
  "next_slug",
  nextSlugSignature,
  Plv8.file<typeof import("./plv8/next-slug.ts")>(file("next-slug.ts")),
);
const claimSlug = Plv8.make(
  "claim_slug",
  claimSlugSignature,
  Plv8.file<typeof import("./plv8/claim-slug.ts")>(file("claim-slug.ts")),
);
const touch = Plv8.trigger(
  "posts_touch",
  touchSignature,
  Plv8.file<typeof import("./plv8/touch.ts")>(file("touch.ts")),
);
const types = Plv8.make(
  "plv8_types",
  typesSignature,
  Plv8.file<typeof import("./plv8/types.ts")>(file("types.ts")),
);

const app = Database.make(
  "plv8",
  Plv8.extension,
  posts,
  slugify,
  nextSlug,
  claimSlug,
  types,
  touch,
  Trigger.make("posts_touch", {
    table: posts,
    timing: "BEFORE",
    events: ["INSERT", "UPDATE"],
    function: touch,
  }),
);

/** Runs `body` when PL/v8 is installed; otherwise skips (or fails under REQUIRE_PLV8). */
const withPlv8 = <A, E>(body: Effect.Effect<A, E, Env>) =>
  Effect.gen(function* () {
    const available = yield* rawQuery(`SELECT 1 FROM pg_available_extensions WHERE name = 'plv8'`);
    if (available.length === 0 && process.env.REQUIRE_PLV8 === undefined) {
      yield* Effect.logWarning("PL/v8 is not installed on this server; skipping");
      return;
    }
    yield* body;
  });

export const postgresPlv8 = (h: Harness) => {
  describe("plv8", () => {
    test(h, "calls a function bundled from its file, and runs its trigger", () =>
      withPlv8(
        Effect.gen(function* () {
          const db = yield* setup(h, app);
          yield* db.insert(posts).values([
            { id: 1, title: "Hello, World!" },
            { id: 2, title: "Effect ORM" },
          ]);
          const rows = yield* db
            .select({ id: posts.id, slug: slugify({ input: posts.title, max: 5 }) })
            .from(posts)
            .orderBy(asc(posts.id));
          expect(rows).toEqual([
            { id: 1, slug: "hello" },
            { id: 2, slug: "effec" },
          ]);
          const touched = yield* db.select({ at: posts.updatedAt }).from(posts).limit(1).one();
          expect(touched.at && DateTime.formatIso(touched.at)).toBe("2026-01-01T00:00:00.000Z");
        }),
      ),
    );

    test(h, "runs an Effect program with a SqlClient over plv8.execute", () =>
      withPlv8(
        Effect.gen(function* () {
          const db = yield* setup(h, app);
          yield* db.insert(posts).values([
            { id: 1, title: "Hello", slug: "hello" },
            { id: 2, title: "Hello", slug: "hello-2" },
          ]);
          const next = yield* db
            .select({ slug: nextSlug({ title: "Hello" }) })
            .from(posts)
            .limit(1)
            .one();
          expect(next.slug).toBe("hello-3");
        }),
      ),
    );

    test(h, "rolls back a failed subtransaction, and goes on", () =>
      withPlv8(
        Effect.gen(function* () {
          const db = yield* setup(h, app);
          yield* db.insert(posts).values([
            { id: 1, title: "A", slug: "taken" },
            { id: 2, title: "B", slug: "free" },
          ]);
          const claimed = yield* db
            .select({
              ok: claimSlug({ id: 2, slug: "taken" }),
              again: claimSlug({ id: 2, slug: "mine" }),
            })
            .from(posts)
            .limit(1)
            .one();
          expect(claimed).toEqual({ ok: false, again: true });
          const slugs = yield* db.select({ slug: posts.slug }).from(posts).orderBy(asc(posts.id));
          expect(slugs.map((r) => r.slug)).toEqual(["taken", "mine"]);
        }),
      ),
    );

    test(h, "passes each type as Plv8.JsValue says", () =>
      withPlv8(
        Effect.gen(function* () {
          yield* setup(h, app);
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql.unsafe<{ kinds: string }>(
            `SELECT plv8_types(9007199254740993::bigint, 1.5::numeric, now(), '{"a":1}'::jsonb, ARRAY[1,2], '\\x0102'::bytea) AS kinds`,
          ).withoutTransform;
          expect(JSON.parse(rows[0]!.kinds)).toEqual({
            big: "bigint",
            num: "number",
            at: "Date",
            doc: "object",
            ints: "Array<number,number>",
            bytes: "Uint8Array",
          });
        }),
      ),
    );
  });
};
