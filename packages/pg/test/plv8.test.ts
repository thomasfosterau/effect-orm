import * as vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { Database, Migration, Snapshot } from "@thomasfosterau/effect-orm";
import { Column, Migrator, Plv8, Trigger } from "../src/index.ts";
import {
  nextSlugSignature,
  posts,
  slugifySignature,
  touchSignature,
} from "./fixtures/plv8/schema.ts";

const fixture = (name: string) => import.meta.resolve(`./fixtures/plv8/${name}`);

const slugify = Plv8.make(
  "slugify",
  slugifySignature,
  Plv8.file<typeof import("./fixtures/plv8/slugify.ts")>(fixture("slugify.ts")),
);

const nextSlug = Plv8.make(
  "next_slug",
  nextSlugSignature,
  Plv8.file<typeof import("./fixtures/plv8/next-slug.ts")>(fixture("next-slug.ts")),
);

const touch = Plv8.trigger(
  "posts_touch",
  touchSignature,
  Plv8.file<typeof import("./fixtures/plv8/touch.ts")>(fixture("touch.ts")),
);

const touchTrigger = Trigger.make("posts_touch", {
  table: posts,
  timing: "BEFORE",
  events: ["INSERT", "UPDATE"],
  function: touch,
});

const app = Database.make("app", Plv8.extension, posts, slugify, nextSlug, touch, touchTrigger);

const snapshot = (database: Database.AnyDatabase) =>
  Snapshot.fromDatabase(database, Migrator.renderer.dialect);

const body = (database: Database.AnyDatabase, name: string): string => {
  const o = snapshot(database).objects.find((o) => o.kind === "function" && o.name === name);
  if (!o) throw new Error(`no function ${name}`);
  return (o.definition as { readonly body: string }).body;
};

/** Runs a function body as PL/v8 does: a JavaScript function of the arguments. */
const call = (
  source: string,
  params: ReadonlyArray<string>,
  args: ReadonlyArray<unknown>,
  plv8: object = {},
): unknown => {
  // No timers, no process: only what PL/v8 offers.
  const context = vm.createContext({ plv8, INFO: 17, WARNING: 19 });
  const fn = vm.runInContext(`(function (${params.join(", ")}) {\n${source}\n})`, context);
  return fn(...args);
};

const triggerParams = [
  "NEW",
  "OLD",
  "TG_NAME",
  "TG_WHEN",
  "TG_LEVEL",
  "TG_OP",
  "TG_RELID",
  "TG_TABLE_NAME",
  "TG_TABLE_SCHEMA",
  "TG_ARGV",
];

describe("PL/v8 functions from files", () => {
  it("bundles the file, and calls its default export with the arguments by name", () => {
    const source = body(app, "slugify");
    expect(source).toMatch(/^\/\/ effect-orm: bundled from slugify\.ts\n/);
    expect(call(source, ["input", "max"], ["Hello, World!", 5])).toBe("hello");
    expect(call(source, ["input", "max"], ["Hello, World!", 80])).toBe("hello-world");
  });

  it("bundles only what the file uses: no ORM, no Effect for a plain implementation", () => {
    const source = body(app, "slugify");
    // The wrapper and the namespace object; an Effect program is ~220 KB.
    expect(source.length).toBeLessThan(2500);
    expect(source).not.toMatch(/effect-orm\/|node_modules|\/home\//);
  });

  it("bundles the same text from a path or a URL", () => {
    const fromUrl = Plv8.bundle(fixture("slugify.ts"));
    const fromPath = Plv8.bundle(new URL(fixture("slugify.ts")).pathname);
    expect(fromPath).toBe(fromUrl);
  });

  it("runs an Effect program, with statements through plv8.execute and logs through elog", () => {
    const executed: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const logs: Array<readonly [number, string]> = [];
    const plv8 = {
      execute: (sql: string, args: ReadonlyArray<unknown>) => {
        executed.push([sql, [...args]]);
        return [{ n: 2 }];
      },
      elog: (level: number, message: string) => logs.push([level, message]),
    };
    const result = call(body(app, "next_slug"), ["title"], ["Hello World"], plv8);
    expect(result).toBe("hello-world-3");
    expect(executed).toEqual([
      [
        `SELECT count(*)::int AS n FROM posts WHERE slug = $1 OR slug LIKE $2`,
        ["hello-world", "hello-world-%"],
      ],
    ]);
    expect(logs).toEqual([[17, "slug for Hello World: 2 taken"]]);
  });

  it("raises the database's own error when a statement fails", () => {
    const error = Object.assign(new Error('relation "posts" does not exist'), {
      sqlerrcode: "42P01",
    });
    const plv8 = {
      execute: () => {
        throw error;
      },
      elog: () => undefined,
    };
    expect(() => call(body(app, "next_slug"), ["title"], ["x"], plv8)).toThrow(error);
  });

  it("passes trigger rows by the table's keys, and maps the returned row back to columns", () => {
    const source = body(app, "posts_touch");
    const inserted = call(source, triggerParams, [
      { id: 1, title: "Hello", slug: null, updated_at: null },
      undefined,
      "posts_touch",
      "BEFORE",
      "ROW",
      "INSERT",
      1,
      "posts",
      "public",
      [],
    ]) as Record<string, unknown>;
    expect({ ...inserted, updated_at: (inserted.updated_at as Date).getTime() }).toEqual({
      id: 1,
      title: "Hello",
      slug: "hello",
      updated_at: 0,
    });

    const row = { id: 1, title: "Same", slug: "kept", updated_at: null };
    const unchanged = call(source, triggerParams, [
      row,
      row,
      "posts_touch",
      "BEFORE",
      "ROW",
      "UPDATE",
      1,
      "posts",
      "public",
      [],
    ]);
    expect(unchanged).toEqual(row);
  });

  it("creates the extension first, and replaces a function in place when its file changes", () => {
    const v1 = Database.make("app", Plv8.extension, posts, slugify);
    const create = Migration.render(
      Migrator.renderer,
      Snapshot.empty,
      snapshot(v1),
      Snapshot.diff(Snapshot.empty, snapshot(v1)),
    ).statements;
    expect(create[0]).toBe(`CREATE EXTENSION IF NOT EXISTS "plv8"`);
    expect(create.at(-1)).toMatch(
      /^CREATE OR REPLACE FUNCTION "slugify"\("input" text, "max" integer DEFAULT 80\) RETURNS text LANGUAGE plv8 IMMUTABLE AS/,
    );

    // Unchanged: nothing to do.
    expect(Snapshot.diff(snapshot(v1), snapshot(v1))).toEqual([]);

    const v2 = Database.make(
      "app",
      Plv8.extension,
      posts,
      Plv8.make("slugify", slugifySignature, Plv8.file(fixture("slugify-v2.ts"))),
    );
    const changes = Snapshot.diff(snapshot(v1), snapshot(v2));
    const statements = Migration.render(
      Migrator.renderer,
      snapshot(v1),
      snapshot(v2),
      changes,
    ).statements;
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE OR REPLACE FUNCTION "slugify"/);
    expect(statements[0]).toContain(`replace(/[^a-z0-9]+/g,"_")`);
  });

  it("takes PL/v8 source as it is", () => {
    const double = Plv8.make(
      "double",
      { args: { n: Column.integer() }, returns: Column.integer() },
      Plv8.source("return n * 2;"),
    );
    expect(body(Database.make("x", Plv8.extension, double), "double")).toBe("return n * 2;");
  });

  it("explains a file that cannot be bundled for PL/v8", () => {
    const fn = Plv8.make(
      "node_only",
      { returns: Column.text() },
      Plv8.file(fixture("node-only.ts")),
    );
    expect(() => body(Database.make("x", Plv8.extension, fn), "node_only")).toThrow(
      /could not bundle .*node-only\.ts:\n.*node:fs/,
    );
  });

  it("checks the file against the declaration, and the database for the extension", () => {
    // Types only: none of this runs.
    const check = () => {
      Plv8.make(
        "wrong",
        slugifySignature,
        // @ts-expect-error returns a number where the declaration says text
        Plv8.file<typeof import("./fixtures/plv8/wrong.ts")>(fixture("wrong.ts")),
      );
      // @ts-expect-error a PL/v8 function needs the plv8 extension
      Database.make("x", posts, slugify);
    };
    expect(check).toBeTypeOf("function");
  });
});
