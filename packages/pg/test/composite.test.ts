import { describe, expect, it } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Column, Composite } from "../src/index.ts";

/** A NULL field, and a field with a value, as `parseRow` gives them. */
const NULL = Option.none<string>();
const callback = Option.some<string>;

describe("Composite text form", () => {
  it.each([
    ["()", [NULL]],
    ["(,)", [NULL, NULL]],
    ["(a,)", [callback("a"), NULL]],
    ["(,b)", [NULL, callback("b")]],
    ['("",b)', [callback(""), callback("b")]],
    [
      '("a,b","say ""hi""","back\\\\slash")',
      [callback("a,b"), callback('say "hi"'), callback("back\\slash")],
    ],
    [
      "(1 Main St,Melbourne,3000,f,)",
      [callback("1 Main St"), callback("Melbourne"), callback("3000"), callback("f"), NULL],
    ],
  ] as const)("parses %s", (text, fields) => {
    expect(Composite.parseRow(text)).toEqual(Option.some(fields));
  });

  it("refuses malformed text", () => {
    expect(Composite.parseRow("a,b")).toEqual(Option.none());
    expect(Composite.parseRow('("a"x)')).toEqual(Option.none());
    expect(Composite.parseRow('("a)')).toEqual(Option.none());
  });

  it("formats what it parses", () => {
    const fields = [
      callback("a,b"),
      NULL,
      callback('say "hi"'),
      callback("back\\slash"),
      callback(""),
    ];
    expect(Composite.parseRow(Composite.formatRow(fields))).toEqual(Option.some(fields));
  });
});

describe("Composite json fields", () => {
  const doc = Composite.make("doc", { body: Column.jsonb(Schema.Struct({ n: Schema.Finite })) });
  const decode = Schema.decodeUnknownExit(doc.codec);

  it("decodes a json field from its text", () => {
    expect(decode('("{""n"": 1}")')).toStrictEqual(Exit.succeed({ body: { n: 1 } }));
  });

  it("fails to decode malformed json instead of throwing", () => {
    const exit = decode('("{not json")');
    expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true);
  });
});
