/**
 * Compiled SQL marks parameter slots with NUL characters, so text written
 * into it (names, JSON path keys, inlined literals) must not forge one.
 */
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { Dialect, Json, Table } from "@thomasfosterau/effect-orm";
import { Column } from "../src/index.ts";

const prefs = Table.make("prefs", {
  doc: Column.jsonb(Schema.Record(Schema.String, Schema.String)),
});

const forged = "x\u00000\u0000";

describe("NUL in SQL text", () => {
  it("is refused in JSON path keys", () => {
    for (const inline of [false, true]) {
      const c = new Dialect.Compiler(Dialect.postgres, inline);
      expect(() => c.node(Json.get(prefs.doc, forged).node)).toThrow(/NUL/);
    }
  });

  it("is refused in quoted names and inlined literals", () => {
    expect(() => Dialect.postgres.quote(forged)).toThrow(/NUL/);
    expect(() => Dialect.sqlite.quote(forged)).toThrow(/NUL/);
    expect(() => Dialect.postgres.literal(forged)).toThrow(/NUL/);
    expect(() => Dialect.sqlite.literal(forged)).toThrow(/NUL/);
  });

  it("leaves ordinary keys alone", () => {
    const c = new Dialect.Compiler(Dialect.postgres, true);
    expect(c.node(Json.get(prefs.doc, "it's").node)).toBe(`("prefs"."doc" -> 'it''s')`);
  });
});
