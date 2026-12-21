import { describe, expect, it } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Column, Composite } from "../src/index.ts";

describe("Composite text form", () => {
  it.each([
    ["()", [undefined]],
    ["(,)", [undefined, undefined]],
    ["(a,)", ["a", undefined]],
    ["(,b)", [undefined, "b"]],
    ['("",b)', ["", "b"]],
    ['("a,b","say ""hi""","back\\\\slash")', ["a,b", 'say "hi"', "back\\slash"]],
    ["(1 Main St,Melbourne,3000,f,)", ["1 Main St", "Melbourne", "3000", "f", undefined]],
  ] as const)("parses %s", (text, fields) => {
    expect(Composite.parseRow(text)).toEqual(fields);
  });

  it("refuses malformed text", () => {
    expect(Composite.parseRow("a,b")).toBeUndefined();
    expect(Composite.parseRow('("a"x)')).toBeUndefined();
    expect(Composite.parseRow('("a)')).toBeUndefined();
  });

  it("formats what it parses", () => {
    const fields = ["a,b", undefined, 'say "hi"', "back\\slash", ""];
    expect(Composite.parseRow(Composite.formatRow(fields))).toEqual(fields);
  });
});

describe("Composite json fields", () => {
  const doc = Composite.make("doc", { body: Column.jsonb(Schema.Struct({ n: Schema.Number })) });
  const decode = Schema.decodeUnknownExit(doc.codec);

  it("decodes a json field from its text", () => {
    expect(decode('("{""n"": 1}")')).toStrictEqual(Exit.succeed({ body: { n: 1 } }));
  });

  it("fails to decode malformed json instead of throwing", () => {
    const exit = decode('("{not json")');
    expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true);
  });
});
